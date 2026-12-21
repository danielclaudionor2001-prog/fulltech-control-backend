import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import {
  CreateFaceLivenessSessionCommand,
  DeleteFacesCommand,
  GetFaceLivenessSessionResultsCommand,
  IndexFacesCommand,
  RekognitionClient,
  SearchFacesByImageCommand,
} from '@aws-sdk/client-rekognition';

@Injectable()
export class FaceProvider {
  constructor(private readonly config: ConfigService) {}

  get settings() {
    return {
      enabled: this.config.get('ATTENDANCE_FACIAL_ENABLED') === 'true',
      region: this.config.get<string>('ATTENDANCE_AWS_REGION') || '',
      collection: this.config.get<string>('ATTENDANCE_FACE_COLLECTION') || '',
      browserRole: this.config.get<string>('ATTENDANCE_BROWSER_ROLE_ARN') || '',
      noticeVersion: this.config.get<string>('ATTENDANCE_NOTICE_VERSION') || '',
      noticeUrl: this.config.get<string>('ATTENDANCE_NOTICE_URL') || '',
    };
  }

  assertReady() {
    const s = this.settings;
    if (
      !s.enabled ||
      !s.region ||
      !s.collection ||
      !s.browserRole ||
      !s.noticeVersion ||
      !s.noticeUrl.startsWith('https://')
    ) {
      throw new ServiceUnavailableException(
        'Ponto facial em preparação. O administrador precisa concluir a configuração e o aviso de privacidade.',
      );
    }
    return s;
  }

  private client() {
    return new RekognitionClient({
      region: this.assertRemovalReady().region,
      maxAttempts: 1,
    });
  }

  assertRemovalReady() {
    const settings = this.settings;
    if (!settings.region || !settings.collection)
      throw new ServiceUnavailableException(
        'A configuração do provedor facial está pendente.',
      );
    return settings;
  }

  async start() {
    const s = this.assertReady();
    const result = await this.client().send(
      new CreateFaceLivenessSessionCommand({
        ClientRequestToken: randomUUID(),
        Settings: { AuditImagesLimit: 0 },
      }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
    if (!result.SessionId) throw new Error('Missing liveness session');
    // These short-lived credentials can only stream a liveness challenge, never search or enroll faces.
    const role = await new STSClient({ region: s.region, maxAttempts: 1 }).send(
      new AssumeRoleCommand({
        RoleArn: s.browserRole,
        RoleSessionName: `attendance-${randomUUID()}`,
        DurationSeconds: 900,
        Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: 'rekognition:StartFaceLivenessSession',
              Resource: '*',
            },
          ],
        }),
      }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
    const credentials = role.Credentials;
    if (
      !credentials?.AccessKeyId ||
      !credentials.SecretAccessKey ||
      !credentials.SessionToken ||
      !credentials.Expiration
    )
      throw new Error('Missing temporary credentials');
    return {
      sessionId: result.SessionId,
      region: s.region,
      credentials: {
        accessKeyId: credentials.AccessKeyId,
        secretAccessKey: credentials.SecretAccessKey,
        sessionToken: credentials.SessionToken,
        expiration: credentials.Expiration.toISOString(),
      },
    };
  }

  async liveImage(sessionId: string): Promise<Uint8Array> {
    this.assertReady();
    const result = await this.client().send(
      new GetFaceLivenessSessionResultsCommand({ SessionId: sessionId }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
    if (
      result.Status !== 'SUCCEEDED' ||
      !Number.isFinite(result.Confidence) ||
      (result.Confidence ?? 0) < 95 ||
      !result.ReferenceImage?.Bytes
    ) {
      throw new ServiceUnavailableException(
        'Não foi possível confirmar sua presença na câmera. Inicie uma nova verificação.',
      );
    }
    return result.ReferenceImage.Bytes;
  }

  async match(image: Uint8Array) {
    const result = await this.client().send(
      new SearchFacesByImageCommand({
        CollectionId: this.assertReady().collection,
        Image: { Bytes: image },
        MaxFaces: 1,
        FaceMatchThreshold: 99,
      }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
    return result.FaceMatches?.[0]?.Face?.FaceId ?? null;
  }

  async enroll(image: Uint8Array, referenceId: string) {
    const result = await this.client().send(
      new IndexFacesCommand({
        CollectionId: this.assertReady().collection,
        Image: { Bytes: image },
        ExternalImageId: referenceId,
        MaxFaces: 2,
        QualityFilter: 'HIGH',
        DetectionAttributes: [],
      }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
    const ids = (result.FaceRecords ?? []).flatMap((r) =>
      r.Face?.FaceId ? [r.Face.FaceId] : [],
    );
    if (ids.length !== 1 || result.UnindexedFaces?.length) {
      if (ids.length) await this.remove(ids);
      throw new ServiceUnavailableException(
        'Use uma captura nítida, com apenas seu rosto.',
      );
    }
    return ids[0];
  }

  async remove(ids: string[]) {
    await this.client().send(
      new DeleteFacesCommand({
        CollectionId: this.assertRemovalReady().collection,
        FaceIds: ids,
      }),
      { abortSignal: AbortSignal.timeout(15000) },
    );
  }
}
