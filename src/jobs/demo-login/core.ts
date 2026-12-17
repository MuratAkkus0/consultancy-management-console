// Prospect logins for the German demo installation (AKK-1049, AKK-1044).
// All decisions live here with injected dependencies, so the unit tests need
// neither a database nor SMTP. The real wiring is in ./real.ts, the command
// line in ../demo-login.ts.
//
// Rules this file keeps:
// - Runs only when DEMO_LOGIN_ENABLED=true and APP_WEB_HOST is the demo host.
// - One prospect at a time: create refuses while another p* login is active.
// - The password is generated here, handed to sendMail and nowhere else. It is
//   never returned, printed or logged.
export const DEMO_HOST = "demo.akkusstudio.com";
export const DEMO_EMAIL_DOMAIN = "demo.akkusstudio.com";
export const DEFAULT_DAYS = 14;
export const MAX_DAYS = 30;
const LABEL_RE = /^p\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LoginRecord {
  label: string;
  createdAt: string; // ISO
  expiresAt: string; // ISO
  revokedAt?: string; // ISO, set by revoke / expire
}
export interface LoginState {
  logins: LoginRecord[];
}

export interface DemoLoginConfig {
  enabled: boolean;
  webHost: string;
  webUrl: string;
  credentialTo: string | undefined;
}

export interface DemoLoginDeps {
  config: DemoLoginConfig;
  readState: () => Promise<LoginState>;
  writeState: (state: LoginState) => Promise<void>;
  createUser: (input: {
    email: string;
    name: string;
    password: string;
    role: "admin";
  }) => Promise<void>;
  // Returns false when no such user exists.
  deactivateUser: (email: string) => Promise<boolean>;
  deleteSessions: (email: string) => Promise<void>;
  lastSessionAt: (email: string) => Promise<Date | null>;
  userStatus: (email: string) => Promise<string | null>;
  isRecipientAllowed: (address: string) => boolean;
  sendMail: (mail: {
    to: string;
    subject: string;
    text: string;
    html: string;
  }) => Promise<void>;
  generatePassword: () => string;
  now: () => Date;
}

export class DemoLoginError extends Error {}

export const emailFor = (label: string) => `${label}@${DEMO_EMAIL_DOMAIN}`;

export const assertRunAllowed = (config: DemoLoginConfig) => {
  if (!config.enabled) {
    throw new DemoLoginError("DEMO_LOGIN_ENABLED is not true; refusing to run.");
  }
  if (config.webHost !== DEMO_HOST) {
    throw new DemoLoginError(
      `APP_WEB_HOST is not ${DEMO_HOST}; this job runs on the demo installation only.`,
    );
  }
};

const assertLabel = (label: string | undefined): string => {
  if (!label || !LABEL_RE.test(label)) {
    throw new DemoLoginError("--label must look like p01 (p and two digits).");
  }
  return label;
};

export const parseDays = (raw: string | undefined): number => {
  if (raw === undefined) return DEFAULT_DAYS;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new DemoLoginError(`--days must be a whole number from 1 to ${MAX_DAYS}.`);
  }
  return days;
};

const isActive = (record: LoginRecord, now: Date) =>
  !record.revokedAt && new Date(record.expiresAt).getTime() > now.getTime();

const escapeHtml = (v: string) =>
  v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const formatUtc = (d: Date) =>
  `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const credentialMail = (input: {
  label: string;
  url: string;
  user: string;
  password: string;
  expiresAt: Date;
}) => {
  const lines = [
    "Guten Tag,",
    "",
    "hier ist Ihr Zugang zur Demo:",
    "",
    `Adresse: ${input.url}`,
    `Benutzer: ${input.user}`,
    `Passwort: ${input.password}`,
    `Gültig bis: ${formatUtc(input.expiresAt)}`,
    "",
    "Der Zugang enthält nur fiktive Beispieldaten. Bitte geben Sie ihn nicht weiter.",
  ];
  return {
    subject: `Demo-Zugang ${input.label}`,
    text: lines.join("\n"),
    html: `<p>${lines.map(escapeHtml).join("<br>")}</p>`,
  };
};

export interface CreateInput {
  label?: string | undefined;
  days?: string | undefined;
  role?: string | undefined;
}

export const createLogin = async (deps: DemoLoginDeps, input: CreateInput) => {
  assertRunAllowed(deps.config);
  const label = assertLabel(input.label);
  const days = parseDays(input.days);
  const role = input.role ?? "admin";
  if (role !== "admin") {
    throw new DemoLoginError("--role must be admin.");
  }
  const to = deps.config.credentialTo;
  if (!to) {
    throw new DemoLoginError("DEMO_LOGIN_CREDENTIAL_TO is not set.");
  }
  if (!deps.isRecipientAllowed(to)) {
    throw new DemoLoginError(
      "DEMO_LOGIN_CREDENTIAL_TO is not on MAIL_RECIPIENT_ALLOWLIST.",
    );
  }

  const now = deps.now();
  // An expired login must not stay usable just because `expire` has not run.
  await sweepExpired(deps, now);
  const state = await deps.readState();
  const active = state.logins.find((l) => isActive(l, now));
  if (active) {
    throw new DemoLoginError(
      `Login ${active.label} is still active (until ${active.expiresAt}); one prospect at a time. Revoke it first.`,
    );
  }
  if (state.logins.some((l) => l.label === label)) {
    throw new DemoLoginError(`Label ${label} was used before; pick a new one.`);
  }

  const email = emailFor(label);
  const password = deps.generatePassword();
  const expiresAt = new Date(now.getTime() + days * DAY_MS);
  await deps.createUser({
    email,
    name: `Demo Zugang ${label}`,
    password,
    role: "admin",
  });
  const record: LoginRecord = {
    label,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  await deps.writeState({ logins: [...state.logins, record] });

  try {
    await deps.sendMail({
      to,
      ...credentialMail({
        label,
        url: deps.config.webUrl,
        user: email,
        password,
        expiresAt,
      }),
    });
  } catch {
    // The password never reached anyone: take the login out of service again.
    await revokeRecord(deps, label, now);
    throw new DemoLoginError(
      `Login ${label} was created but the mail failed; it was revoked again.`,
    );
  }
  return { label, user: email, expiresAt: record.expiresAt };
};

const revokeRecord = async (deps: DemoLoginDeps, label: string, now: Date) => {
  const email = emailFor(label);
  await deps.deactivateUser(email);
  await deps.deleteSessions(email);
  const state = await deps.readState();
  await deps.writeState({
    logins: state.logins.map((l) =>
      l.label === label && !l.revokedAt
        ? { ...l, revokedAt: now.toISOString() }
        : l,
    ),
  });
};

export const revokeLogin = async (
  deps: DemoLoginDeps,
  input: { label?: string | undefined },
) => {
  assertRunAllowed(deps.config);
  const label = assertLabel(input.label);
  const state = await deps.readState();
  if (!state.logins.some((l) => l.label === label)) {
    throw new DemoLoginError(`No login ${label} found.`);
  }
  await revokeRecord(deps, label, deps.now());
  return { label };
};

const sweepExpired = async (deps: DemoLoginDeps, now: Date) => {
  const state = await deps.readState();
  const due = state.logins.filter(
    (l) => !l.revokedAt && new Date(l.expiresAt).getTime() <= now.getTime(),
  );
  for (const login of due) await revokeRecord(deps, login.label, now);
  return due.length;
};

export const expireLogins = async (deps: DemoLoginDeps) => {
  assertRunAllowed(deps.config);
  return { expired: await sweepExpired(deps, deps.now()) };
};

export const listLogins = async (deps: DemoLoginDeps) => {
  assertRunAllowed(deps.config);
  const now = deps.now();
  const state = await deps.readState();
  return Promise.all(
    state.logins.map(async (l) => {
      const email = emailFor(l.label);
      const last = await deps.lastSessionAt(email);
      const status = isActive(l, now)
        ? ((await deps.userStatus(email)) ?? "missing")
        : l.revokedAt
          ? "revoked"
          : "expired";
      return {
        label: l.label,
        created: l.createdAt,
        expires: l.expiresAt,
        status,
        lastSession: last ? last.toISOString() : null,
      };
    }),
  );
};
