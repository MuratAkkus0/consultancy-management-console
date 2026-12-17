import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../../config/env.js";
import { logger } from "../logger.js";
import { errorCodes } from "../log-fields.js";

const log = logger.child({ module: "mailer" });

export const isEmailConfigured = Boolean(
  env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.SMTP_FROM,
);

let transporter: Transporter | null = null;

const getTransporter = (): Transporter => {
  if (!isEmailConfigured) {
    throw new Error(
      "Email is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS and SMTP_FROM.",
    );
  }
  transporter ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
  });
  return transporter;
};

export interface MailOptions {
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}

const domainOf = (address: string) =>
  address.slice(address.lastIndexOf("@") + 1).toLowerCase();

// An allowlist entry is a full address ("a@b.c") or a domain ("@b.c", "b.c").
export const isRecipientAllowed = (
  address: string,
  allowlist: readonly string[] | undefined = env.MAIL_RECIPIENT_ALLOWLIST,
): boolean => {
  if (!allowlist) return true;
  const addr = address.trim().toLowerCase();
  // Each entry must be one plain address: nodemailer would split "a,b" and
  // send to both, so anything list-like or display-name-like is rejected.
  if (/[,;<>"\s]/.test(addr) || addr.split("@").length !== 2) return false;
  const domain = domainOf(addr);
  return allowlist.some((entry) =>
    entry.includes("@") && !entry.startsWith("@")
      ? entry === addr
      : entry.replace(/^@/, "") === domain,
  );
};

export const sendMail = async (options: MailOptions): Promise<void> => {
  let { to } = options;
  if (env.MAIL_RECIPIENT_ALLOWLIST) {
    const all = Array.isArray(to) ? to : [to];
    const kept = all.filter((a) => isRecipientAllowed(a));
    const dropped = all.filter((a) => !kept.includes(a));
    if (dropped.length > 0) {
      // Count and domains only, never a full address.
      log.warn(
        {
          droppedCount: dropped.length,
          droppedDomains: [...new Set(dropped.map(domainOf))],
        },
        "mail recipients dropped by MAIL_RECIPIENT_ALLOWLIST",
      );
    }
    if (kept.length === 0) return;
    to = Array.isArray(options.to) ? kept : kept[0]!;
  }
  await getTransporter().sendMail({
    from: env.SMTP_FROM,
    ...options,
    to,
  });
};

export const verifyMailer = async () => {
  if (!isEmailConfigured) {
    log.warn("SMTP not configured - emails are disabled");
    return;
  }
  try {
    await getTransporter().verify();
    log.info("SMTP connection verified");
  } catch (err) {
    log.error(errorCodes(err), "SMTP verification failed");
  }
};
