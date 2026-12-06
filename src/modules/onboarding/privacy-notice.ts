import { createHash } from "node:crypto";

// Versions of the intake acknowledgement text ("I have read the privacy notice
// of {org}") the server accepts (AKK-541, fix-plan §3). The frontend sends the
// version it displayed; anything else is rejected with 400. Add a new entry
// whenever the wording changes and keep old ones only while a client that
// shows them may still be deployed.
export const PRIVACY_NOTICE_VERSIONS = ["2026-12-06"] as const;

export const PRIVACY_NOTICE_LOCALES = ["de", "en", "tr"] as const;

export interface PrivacyNoticeAck {
  version: (typeof PRIVACY_NOTICE_VERSIONS)[number];
  locale: (typeof PRIVACY_NOTICE_LOCALES)[number];
  url: string;
}

// sha256 over version, locale and privacy-notice URL: identifies exactly which
// text and which controller notice the student saw. A newline separates the
// parts so two different triples can never produce the same input.
export const privacyNoticeContentHash = ({
  version,
  locale,
  url,
}: PrivacyNoticeAck): string =>
  createHash("sha256").update(`${version}\n${locale}\n${url}`).digest("hex");
