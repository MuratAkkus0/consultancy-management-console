import { AssumeRoleCommand, type STSClient } from "@aws-sdk/client-sts";
import { AssumeRoleDeniedError, AssumeRoleFailedError, isAccessDenied } from "./storage-errors.js";

// Credentials are refreshed once less than this is left. The margin must
// exceed the presigned URL lifetime (120 s): a URL cannot outlive the
// credentials that signed it.
interface TemporaryCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

export const REFRESH_MARGIN_MS = 5 * 60_000;
export const SESSION_SECONDS = 3600;

export const createFirmCredentials = ({
  sts,
  roleArn,
  externalId,
  now = Date.now,
}: {
  sts: Pick<STSClient, "send">;
  roleArn: string;
  externalId: string;
  now?: () => number;
}) => {
  let cached: TemporaryCredentials | undefined;
  let inflight: Promise<TemporaryCredentials> | undefined;

  const assume = async () => {
    try {
      const out = await sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: "consultancy-console",
          ExternalId: externalId,
          DurationSeconds: SESSION_SECONDS,
        }),
      );
      const c = out.Credentials;
      if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration) {
        throw new Error("incomplete credentials");
      }
      cached = {
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
        expiration: c.Expiration,
      };
      return cached;
    } catch (err) {
      cached = undefined;
      // Never forward the SDK message: it quotes the role ARN.
      if (isAccessDenied(err)) throw new AssumeRoleDeniedError();
      throw new AssumeRoleFailedError({ cause: err });
    }
  };

  // `force` always asks STS: the probe uses it so a deleted role is noticed
  // within one probe interval and not only when a cached session runs out.
  const get = async ({ force = false }: { force?: boolean } = {}) => {
    if (!force && cached && cached.expiration.getTime() - now() > REFRESH_MARGIN_MS) {
      return cached;
    }
    inflight ??= assume().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };

  return { get };
};

export type FirmCredentials = ReturnType<typeof createFirmCredentials>;
