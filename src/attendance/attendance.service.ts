import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
} from '@nestjs/common';
import { CurrentUserPayload } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { FaceProvider } from './face-provider';
import { StartAttendanceDto } from './attendance.dto';

const profileSelect = {
  status: true,
  acknowledgedAt: true,
  approvedAt: true,
  revokedAt: true,
} as const;
const punchSelect = { id: true, kind: true, recordedAt: true } as const;

@Injectable()
export class AttendanceService {
  constructor(
    private readonly db: PrismaService,
    private readonly faces: FaceProvider,
  ) {}

  async me(user: CurrentUserPayload) {
    const s = this.faces.settings;
    if (!s.enabled)
      return {
        enabled: false,
        mode: 'PILOT',
        profile: null,
        punches: [],
        canRemoveFace: Boolean(s.region && s.collection),
      };
    this.faces.assertReady();
    const [profile, punches] = await Promise.all([
      this.db.attendanceFaceProfile.findUnique({
        where: { userId: user.id },
        select: profileSelect,
      }),
      this.db.attendancePunch.findMany({
        where: { userId: user.id },
        orderBy: { recordedAt: 'desc' },
        take: 100,
        select: punchSelect,
      }),
    ]);
    return {
      enabled: true,
      mode: 'PILOT',
      noticeUrl: s.noticeUrl,
      noticeVersion: s.noticeVersion,
      profile,
      punches,
    };
  }

  async start(user: CurrentUserPayload, dto: StartAttendanceDto) {
    const s = this.faces.assertReady();
    const challenge = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${user.id}`}))`;
      const recent = await tx.attendanceChallenge.count({
        where: {
          userId: user.id,
          createdAt: { gt: new Date(Date.now() - 600000) },
        },
      });
      if (recent >= 5)
        throw new HttpException(
          'Aguarde alguns minutos antes de tentar novamente.',
          429,
        );
      const profile = await tx.attendanceFaceProfile.findUnique({
        where: { userId: user.id },
      });
      if (
        dto.purpose === 'ENROLL' &&
        profile &&
        (profile.status !== 'REVOKED' || profile.providerFaceId)
      ) {
        throw new ConflictException(
          'Seu cadastro facial já existe. Peça a revisão ao administrador.',
        );
      }
      if (
        dto.purpose === 'PUNCH' &&
        (profile?.status !== 'APPROVED' || !profile.providerFaceId)
      ) {
        throw new ForbiddenException(
          'O administrador precisa aprovar seu cadastro facial primeiro.',
        );
      }
      return tx.attendanceChallenge.create({
        data: {
          userId: user.id,
          purpose: dto.purpose,
          kind: dto.purpose === 'PUNCH' ? dto.kind : null,
          profileId: profile?.id,
          noticeVersion: s.noticeVersion,
          expiresAt: new Date(Date.now() + 150000),
        },
      });
    });
    try {
      const provider = await this.faces.start();
      await this.db.attendanceChallenge.update({
        where: { id: challenge.id },
        data: { providerSessionId: provider.sessionId },
      });
      return {
        challengeId: challenge.id,
        expiresAt: challenge.expiresAt,
        ...provider,
      };
    } catch {
      await this.db.attendanceChallenge.update({
        where: { id: challenge.id },
        data: { status: 'FAILED' },
      });
      throw new ServiceUnavailableException(
        'A verificação facial está indisponível. Nenhum ponto foi registrado.',
      );
    }
  }

  async complete(user: CurrentUserPayload, id: string) {
    this.faces.assertReady();
    const challenge = await this.db.attendanceChallenge.findFirst({
      where: { id, userId: user.id },
    });
    if (!challenge) throw new NotFoundException('Verificação não encontrada.');
    // A successful retry returns the same receipt, never a second punch.
    if (challenge.status === 'COMPLETED') {
      return {
        completed: true,
        punch: await this.db.attendancePunch.findUnique({
          where: { challengeId: id },
          select: punchSelect,
        }),
      };
    }
    const claimed = await this.db.attendanceChallenge.updateMany({
      where: {
        id,
        userId: user.id,
        status: 'CREATED',
        expiresAt: { gt: new Date() },
        providerSessionId: { not: null },
      },
      data: { status: 'PROCESSING' },
    });
    if (claimed.count !== 1 || !challenge.providerSessionId)
      throw new ConflictException(
        'Esta verificação expirou ou já foi utilizada.',
      );
    let enrolledFace: string | null = null;
    try {
      const image = await this.faces.liveImage(challenge.providerSessionId);
      const result = await this.db.$transaction(
        async (tx) => {
          if (challenge.purpose === 'ENROLL') {
            // Serialize enrollment across employees so one face cannot race into two profiles.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('attendance:enrollment'))`;
          }
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${user.id}`}))`;
          const currentChallenge = await tx.attendanceChallenge.findUnique({
            where: { id },
          });
          if (
            currentChallenge?.status !== 'PROCESSING' ||
            currentChallenge.expiresAt <= new Date()
          )
            throw new ConflictException('Verificação expirada ou revogada.');
          const currentUser = await tx.user.findUnique({
            where: { id: user.id },
          });
          if (!currentUser?.isActive)
            throw new ForbiddenException('Acesso desativado.');
          const profile = await tx.attendanceFaceProfile.findUnique({
            where: { userId: user.id },
          });
          const match = await this.faces.match(image);
          if (currentChallenge.expiresAt <= new Date())
            throw new ConflictException(
              'A verificação expirou. Inicie uma nova captura.',
            );
          let punch: { id: string; kind: string; recordedAt: Date } | null =
            null;
          if (challenge.purpose === 'ENROLL') {
            if (
              profile &&
              (profile.status !== 'REVOKED' || profile.providerFaceId)
            )
              throw new ConflictException(
                'Cadastro alterado durante a verificação.',
              );
            if (match)
              throw new ForbiddenException(
                'Esta face já tem cadastro. Peça a conferência ao administrador.',
              );
            enrolledFace = await this.faces.enroll(image, id);
            const data = {
              providerFaceId: enrolledFace,
              status: 'PENDING' as const,
              noticeVersion: challenge.noticeVersion,
              acknowledgedAt: new Date(),
              approvedAt: null,
              approvedById: null,
              revokedAt: null,
            };
            await tx.attendanceFaceProfile.upsert({
              where: { userId: user.id },
              create: { userId: user.id, ...data },
              update: data,
            });
          } else {
            if (
              !profile ||
              profile.id !== challenge.profileId ||
              profile.status !== 'APPROVED' ||
              !match ||
              profile.providerFaceId !== match ||
              !challenge.kind
            ) {
              throw new ForbiddenException(
                'O rosto não corresponde ao cadastro aprovado. Nenhum ponto foi registrado.',
              );
            }
            punch = await tx.attendancePunch.create({
              data: { userId: user.id, challengeId: id, kind: challenge.kind },
              select: punchSelect,
            });
          }
          await tx.attendanceChallenge.update({
            where: { id },
            data: { status: 'COMPLETED' },
          });
          await tx.userActivityLog.create({
            data: {
              userId: user.id,
              actorId: user.id,
              type:
                challenge.purpose === 'ENROLL'
                  ? 'attendance.enrollment_pending'
                  : 'attendance.punch',
              message:
                challenge.purpose === 'ENROLL'
                  ? 'Cadastro facial aguardando conferência de identidade.'
                  : 'Marcação operacional confirmada com verificação facial.',
              metadata: {
                challengeId: id,
                ...(punch ? { punchId: punch.id, kind: punch.kind } : {}),
              },
            },
          });
          return { completed: true, punch };
        },
        { timeout: 60000, maxWait: 10000 },
      );
      enrolledFace = null;
      return result;
    } catch (error) {
      if (enrolledFace) {
        // A lost commit acknowledgment must not delete a face already linked to a profile.
        const linked = await this.db.attendanceFaceProfile.findUnique({
          where: { providerFaceId: enrolledFace },
          select: { id: true },
        });
        if (!linked) {
          await this.db.attendanceFaceCleanup.upsert({
            where: { providerFaceId: enrolledFace },
            create: { providerFaceId: enrolledFace },
            update: {},
          });
        }
      }
      await this.db.attendanceChallenge.updateMany({
        where: { id, status: 'PROCESSING' },
        data: { status: 'FAILED' },
      });
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        'Não foi possível concluir a verificação. Nenhum ponto foi registrado.',
      );
    }
  }

  async team() {
    if (!this.faces.settings.enabled)
      return { enabled: false, profiles: [], punches: [] };
    this.faces.assertReady();
    const [profiles, punches] = await Promise.all([
      this.db.attendanceFaceProfile.findMany({
        select: {
          userId: true,
          ...profileSelect,
          user: { select: { name: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.db.attendancePunch.findMany({
        orderBy: { recordedAt: 'desc' },
        take: 200,
        select: {
          ...punchSelect,
          user: { select: { name: true, email: true } },
        },
      }),
    ]);
    return { enabled: true, profiles, punches };
  }

  async cleanup() {
    this.faces.assertRemovalReady();
    const pending = await this.db.attendanceFaceCleanup.findMany({
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    let cleaned = 0;
    for (const item of pending) {
      const linked = await this.db.attendanceFaceProfile.findUnique({
        where: { providerFaceId: item.providerFaceId },
        select: { id: true },
      });
      if (!linked) await this.faces.remove([item.providerFaceId]);
      await this.db.attendanceFaceCleanup.deleteMany({
        where: { id: item.id },
      });
      cleaned++;
    }
    return { cleaned, pending: await this.db.attendanceFaceCleanup.count() };
  }

  async approve(
    actor: CurrentUserPayload,
    userId: string,
    identityChecked: boolean,
  ) {
    this.faces.assertReady();
    if (!identityChecked)
      throw new ForbiddenException(
        'Confirme a conferência presencial da identidade.',
      );
    if (actor.id === userId)
      throw new ForbiddenException(
        'Outro administrador deve conferir sua identidade.',
      );
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${userId}`}))`;
      const currentActor = await tx.user.findUnique({
        where: { id: actor.id },
      });
      if (!currentActor?.isActive || currentActor.role !== 'ADMIN')
        throw new ForbiddenException('Acesso administrativo revogado.');
      const profile = await tx.attendanceFaceProfile.findUnique({
        where: { userId },
      });
      if (profile?.status !== 'PENDING' || !profile.providerFaceId)
        throw new ConflictException(
          'Não existe cadastro pendente para aprovar.',
        );
      const updated = await tx.attendanceFaceProfile.update({
        where: { userId },
        data: {
          status: 'APPROVED',
          approvedById: actor.id,
          approvedAt: new Date(),
        },
        select: profileSelect,
      });
      await tx.userActivityLog.create({
        data: {
          userId,
          actorId: actor.id,
          type: 'attendance.face_approved',
          message: 'Administrador confirmou a identidade do cadastro facial.',
        },
      });
      return updated;
    });
  }

  async revoke(actor: CurrentUserPayload, userId: string) {
    this.faces.assertRemovalReady();
    const profile = await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${userId}`}))`;
      if (actor.id !== userId) {
        const currentActor = await tx.user.findUnique({
          where: { id: actor.id },
        });
        if (!currentActor?.isActive || currentActor.role !== 'ADMIN')
          throw new ForbiddenException('Acesso administrativo revogado.');
      }
      const current = await tx.attendanceFaceProfile.findUnique({
        where: { userId },
      });
      if (!current)
        throw new NotFoundException('Cadastro facial não encontrado.');
      await tx.attendanceFaceProfile.update({
        where: { userId },
        data: { status: 'REVOKED', revokedAt: new Date() },
      });
      await tx.attendanceChallenge.updateMany({
        where: { userId, status: { in: ['CREATED', 'PROCESSING'] } },
        data: { status: 'FAILED' },
      });
      await tx.userActivityLog.create({
        data: {
          userId,
          actorId: actor.id,
          type: 'attendance.face_revoked',
          message: 'Uso do cadastro facial revogado.',
        },
      });
      return current;
    });
    if (profile.providerFaceId) {
      try {
        await this.faces.remove([profile.providerFaceId]);
      } catch {
        throw new ServiceUnavailableException(
          'Cadastro bloqueado. A remoção no provedor está pendente; tente remover novamente.',
        );
      }
      await this.db.attendanceFaceProfile.updateMany({
        where: {
          userId,
          status: 'REVOKED',
          providerFaceId: profile.providerFaceId,
        },
        data: { providerFaceId: null },
      });
    }
    return { revoked: true };
  }
}
