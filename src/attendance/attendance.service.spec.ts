import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AttendanceService } from './attendance.service';
import { PrismaService } from '../prisma/prisma.service';
import { FaceProvider } from './face-provider';
import { CurrentUserPayload } from '../auth/decorators/current-user.decorator';

const user: CurrentUserPayload = {
  id: 'employee-a',
  clerkUserId: 'clerk-a',
  role: 'TECH',
  isActive: true,
};

function setup() {
  const db = {
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    user: { findUnique: jest.fn().mockResolvedValue({ isActive: true }) },
    attendanceChallenge: {
      findFirst: jest.fn(),
      findUnique: jest.fn().mockResolvedValue({
        status: 'PROCESSING',
        expiresAt: new Date(Date.now() + 120000),
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      create: jest
        .fn()
        .mockResolvedValue({ id: 'challenge', expiresAt: new Date() }),
    },
    attendanceFaceProfile: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    attendancePunch: { findUnique: jest.fn(), create: jest.fn() },
    userActivityLog: { create: jest.fn() },
    attendanceFaceCleanup: { upsert: jest.fn() },
  };
  db.$transaction.mockImplementation((work: (tx: unknown) => unknown) =>
    work(db),
  );
  const faces = {
    settings: { enabled: true, noticeVersion: 'pilot-1' },
    assertReady: jest.fn().mockReturnValue({ noticeVersion: 'pilot-1' }),
    assertRemovalReady: jest.fn(),
    liveImage: jest.fn().mockResolvedValue(new Uint8Array([1, 2])),
    match: jest.fn().mockResolvedValue('face-a'),
    enroll: jest.fn(),
    remove: jest.fn(),
    start: jest.fn(),
  };
  const service = new AttendanceService(
    db as unknown as PrismaService,
    faces as unknown as FaceProvider,
  );
  return { db, faces, service };
}

describe('facial attendance security boundaries', () => {
  it('disabled pilot never reads biometric tables or starts AWS', async () => {
    const { service, db, faces } = setup();
    faces.settings.enabled = false;
    expect(await service.me(user)).toMatchObject({
      enabled: false,
      punches: [],
    });
    expect(db.attendanceFaceProfile.findUnique).not.toHaveBeenCalled();
    expect(faces.start).not.toHaveBeenCalled();
  });
  it('cannot complete a challenge owned by a different user', async () => {
    const { service, db, faces } = setup();
    db.attendanceChallenge.findFirst.mockResolvedValue(null);
    await expect(
      service.complete(user, 'other-challenge'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(db.attendanceChallenge.findFirst).toHaveBeenCalledWith({
      where: { id: 'other-challenge', userId: user.id },
    });
    expect(faces.liveImage).not.toHaveBeenCalled();
  });
  it('a replay/in-flight challenge cannot reach the provider', async () => {
    const { service, db, faces } = setup();
    db.attendanceChallenge.findFirst.mockResolvedValue({
      status: 'PROCESSING',
      providerSessionId: 'aws',
    });
    db.attendanceChallenge.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.complete(user, 'challenge')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(faces.liveImage).not.toHaveBeenCalled();
  });
  it('completed retries return the original receipt without another punch', async () => {
    const { service, db, faces } = setup();
    const receipt = { id: 'original', kind: 'ENTRY', recordedAt: new Date() };
    db.attendanceChallenge.findFirst.mockResolvedValue({ status: 'COMPLETED' });
    db.attendancePunch.findUnique.mockResolvedValue(receipt);
    expect(await service.complete(user, 'challenge')).toEqual({
      completed: true,
      punch: receipt,
    });
    expect(db.attendancePunch.create).not.toHaveBeenCalled();
    expect(faces.liveImage).not.toHaveBeenCalled();
  });
  it('matching a different employee never creates a punch', async () => {
    const { service, db, faces } = setup();
    db.attendanceChallenge.findFirst.mockResolvedValue({
      status: 'CREATED',
      providerSessionId: 'aws',
      purpose: 'PUNCH',
      profileId: 'profile-a',
      kind: 'ENTRY',
    });
    db.attendanceFaceProfile.findUnique.mockResolvedValue({
      id: 'profile-a',
      status: 'APPROVED',
      providerFaceId: 'face-b',
    });
    await expect(service.complete(user, 'challenge')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(faces.match).toHaveBeenCalled();
    expect(db.attendancePunch.create).not.toHaveBeenCalled();
  });
  it('provider liveness failure cannot fall back to selfie or a punch', async () => {
    const { service, db, faces } = setup();
    db.attendanceChallenge.findFirst.mockResolvedValue({
      status: 'CREATED',
      providerSessionId: 'aws',
      purpose: 'PUNCH',
    });
    faces.liveImage.mockRejectedValue(new Error('provider down'));
    await expect(service.complete(user, 'challenge')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(db.attendancePunch.create).not.toHaveBeenCalled();
    expect(faces.match).not.toHaveBeenCalled();
  });
  it('approved matching face creates only server-timestamped receipt', async () => {
    const { service, db } = setup();
    db.attendanceChallenge.findFirst.mockResolvedValue({
      status: 'CREATED',
      providerSessionId: 'aws',
      purpose: 'PUNCH',
      profileId: 'profile-a',
      kind: 'ENTRY',
    });
    db.attendanceFaceProfile.findUnique.mockResolvedValue({
      id: 'profile-a',
      status: 'APPROVED',
      providerFaceId: 'face-a',
    });
    db.attendancePunch.create.mockResolvedValue({
      id: 'punch-a',
      kind: 'ENTRY',
      recordedAt: new Date(),
    });
    expect((await service.complete(user, 'challenge')).completed).toBe(true);
    expect(db.attendancePunch.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { userId: user.id, challengeId: 'challenge', kind: 'ENTRY' },
      }),
    );
    expect(db.userActivityLog.create).toHaveBeenCalled();
  });
  it('employee without an approved face cannot start a punch', async () => {
    const { service, db, faces } = setup();
    db.attendanceFaceProfile.findUnique.mockResolvedValue({
      status: 'PENDING',
    });
    await expect(
      service.start(user, {
        purpose: 'PUNCH',
        kind: 'ENTRY',
        acknowledged: true,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(faces.start).not.toHaveBeenCalled();
  });
  it.each(['FAILED', 'EXPIRED'])(
    'a %s capture cannot complete after it was claimed',
    async (status) => {
      const { service, db, faces } = setup();
      db.attendanceChallenge.findFirst.mockResolvedValue({
        status: 'CREATED',
        providerSessionId: 'aws',
        purpose: 'PUNCH',
        profileId: 'profile-a',
        kind: 'ENTRY',
      });
      db.attendanceChallenge.findUnique.mockResolvedValue({
        status: status === 'EXPIRED' ? 'PROCESSING' : status,
        expiresAt: new Date(Date.now() - 1000),
      });
      await expect(service.complete(user, 'challenge')).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(faces.match).not.toHaveBeenCalled();
      expect(db.attendancePunch.create).not.toHaveBeenCalled();
    },
  );
  it('the employee can remove their biometric profile even when new captures are disabled', async () => {
    const { service, db, faces } = setup();
    faces.settings.enabled = false;
    db.attendanceFaceProfile.findUnique.mockResolvedValue({
      providerFaceId: 'face-a',
    });
    expect(await service.revoke(user, user.id)).toEqual({ revoked: true });
    expect(faces.assertReady).not.toHaveBeenCalled();
    expect(faces.remove).toHaveBeenCalledWith(['face-a']);
    expect(db.attendancePunch.create).not.toHaveBeenCalled();
  });
  it('an administrator cannot approve their own face or omit identity review', async () => {
    const { service, db } = setup();
    await expect(
      service.approve({ ...user, role: 'ADMIN' }, user.id, true),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.approve({ ...user, role: 'ADMIN' }, 'other', false),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
