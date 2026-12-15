// Email templates: user-controlled values (names, document names, rejection
// reasons, URLs) must reach the HTML only escaped, links must point where the
// caller says, and optional branding/reviewer details must appear only when set.
import { describe, expect, it, vi } from "vitest";

const baseEnv = {
  APP_NAME: "Acme Consult",
  APP_WEB_URL: "https://app.example.test",
  APP_WEB_HOST: "app.example.test",
  EMAIL_LOGO_URL: undefined as string | undefined,
  SUPPORT_EMAIL: undefined as string | undefined,
  SUPPORT_PHONE: undefined as string | undefined,
  APP_DEFAULT_LANGUAGE: "tr" as "tr" | "en" | "de",
};

const loadTemplates = async (over: Partial<typeof baseEnv> = {}) => {
  vi.resetModules();
  vi.doMock("../../config/env.js", () => ({ env: { ...baseEnv, ...over } }));
  return import("./templates.js");
};

const XSS = `<script>alert("x")</script>&'`;
const XSS_ESCAPED =
  "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;";

const url = "https://app.example.test/reset?token=a&b=c";
const urlEscaped = "https://app.example.test/reset?token=a&amp;b=c";

describe("resetPasswordEmail", () => {
  it("links to the given URL in the button and the fallback link", async () => {
    const { resetPasswordEmail } = await loadTemplates();
    const mail = resetPasswordEmail({ url, name: "Ada" });

    expect(mail.subject).toBe("Şifre sıfırlama isteği · Acme Consult");
    // Button + fallback link both point to the escaped URL.
    expect(mail.html.split(`href="${urlEscaped}"`)).toHaveLength(3);
    expect(mail.text).toContain(url);
    expect(mail.text).toContain("Merhaba Ada,");
    expect(mail.text).toContain("1 saat sonra");
  });

  it("escapes the recipient name in the HTML", async () => {
    const { resetPasswordEmail } = await loadTemplates();
    const mail = resetPasswordEmail({ url, name: XSS, expiresInHours: 2 });

    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain(`Merhaba ${XSS_ESCAPED},`);
    expect(mail.html).toContain("2 saat sonra");
  });

  it("escapes a URL that tries to break out of the href attribute", async () => {
    const { resetPasswordEmail } = await loadTemplates();
    const evil = `https://x.test/"><img src=x onerror=alert(1)>`;
    const mail = resetPasswordEmail({ url: evil });

    expect(mail.html).not.toContain(`"><img`);
    expect(mail.html).toContain(
      `href="https://x.test/&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"`,
    );
  });

  it("greets without a name when none is given", async () => {
    const { resetPasswordEmail } = await loadTemplates();
    const mail = resetPasswordEmail({ url });
    expect(mail.text.startsWith("Merhaba,\n")).toBe(true);
  });
});

describe("verifyEmail", () => {
  it("links to the verification URL and escapes the name", async () => {
    const { verifyEmail } = await loadTemplates();
    const mail = verifyEmail({ url, name: XSS, expiresInHours: 24 });

    expect(mail.subject).toBe("E-posta adresinizi doğrulayın · Acme Consult");
    expect(mail.html).toContain(`href="${urlEscaped}"`);
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain(XSS_ESCAPED);
    expect(mail.text).toContain("24 saat boyunca");
  });
});

describe("branding", () => {
  it("escapes the app name and omits optional contact lines when unset", async () => {
    const { verifyEmail } = await loadTemplates({ APP_NAME: "A&B <Co>" });
    const mail = verifyEmail({ url });

    expect(mail.html).toContain("A&amp;B &lt;Co&gt;");
    expect(mail.html).not.toContain("<Co>");
    expect(mail.html).not.toContain("mailto:");
    expect(mail.html).not.toContain("tel:");
    expect(mail.html).not.toContain("<img");
    expect(mail.html).toContain(`href="https://app.example.test"`);
  });

  it("renders the logo, support email and a dialable phone link when set", async () => {
    const { verifyEmail } = await loadTemplates({
      EMAIL_LOGO_URL: "https://cdn.example.test/logo.png",
      SUPPORT_EMAIL: "help@example.test",
      SUPPORT_PHONE: "+49 (30) 123-45",
    });
    const mail = verifyEmail({ url });

    expect(mail.html).toContain(
      `<img src="https://cdn.example.test/logo.png" width="200" alt="Acme Consult"`,
    );
    expect(mail.html).toContain(`href="mailto:help@example.test"`);
    expect(mail.html).toContain(`href="tel:+493012345"`);
    expect(mail.text).toContain("help@example.test · +49 (30) 123-45");
  });
});

const uploadedAt = new Date("2026-03-01T09:30:00Z");

describe("document uploaded emails", () => {
  const input = {
    recipientName: "Consultant",
    uploaderName: XSS,
    documentName: `<b>passport</b>.pdf`,
    documentTypeName: "Passport & ID",
    url: "https://app.example.test/dashboard/documents",
    uploadedAt,
  };

  it("consultant variant: names the student, escaped, and lists the details", async () => {
    const { documentUploadedForConsultantEmail } = await loadTemplates();
    const mail = documentUploadedForConsultantEmail(input);

    expect(mail.subject).toBe(
      "Öğrenciniz yeni bir belge yükledi: <b>passport</b>.pdf · Acme Consult",
    );
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).not.toContain("<b>passport</b>");
    expect(mail.html).toContain("&lt;b&gt;passport&lt;/b&gt;.pdf");
    expect(mail.html).toContain("Passport &amp; ID");
    expect(mail.html).toContain(`Öğrenciniz <strong`);
    expect(mail.html).toContain(XSS_ESCAPED);
    expect(mail.html).toContain(">Öğrenci</td>");
    expect(mail.html).toContain(`href="${input.url}"`);
    // Time is rendered in Europe/Berlin (UTC+1 in March).
    expect(mail.text).toContain("Yüklenme: 1 Mart 2026 10:30");
    expect(mail.text).toContain(`Öğrenci: ${XSS}`);
  });

  it("student variant labels the uploader as the consultant", async () => {
    const { documentUploadedForStudentEmail } = await loadTemplates();
    const mail = documentUploadedForStudentEmail({
      ...input,
      uploaderName: "Dan Işık",
    });

    expect(mail.html).toContain(">Yükleyen danışman</td>");
    expect(mail.html).toContain("Danışmanınız <strong");
    expect(mail.text).toContain("Yükleyen danışman: Dan Işık");
  });

  it("admin variant never reveals who uploaded", async () => {
    const { documentUploadedByAdminForStudentEmail } = await loadTemplates();
    const mail = documentUploadedByAdminForStudentEmail({
      // An uploaderName sneaking in at runtime must still not be shown.
      ...({ uploaderName: "Admin Person" } as object),
      documentName: "cv.pdf",
      documentTypeName: "CV",
      url: input.url,
    });

    expect(mail.html).not.toContain("Admin Person");
    expect(mail.text).not.toContain("Admin Person");
    expect(mail.html).not.toContain("Yüklenme");
    expect(mail.text).not.toContain("Yüklenme");
  });
});

describe("document reviewed emails", () => {
  const base = {
    recipientName: "Stu",
    documentName: "transcript.pdf",
    documentTypeName: "Transcript",
    url: "https://app.example.test/dashboard/documents",
  };

  it("rejected: shows the escaped reason, reviewer and danger colour", async () => {
    const { documentReviewedForStudentEmail } = await loadTemplates();
    const mail = documentReviewedForStudentEmail({
      ...base,
      reviewerName: XSS,
      reviewStatus: "rejected",
      reason: `blurry <img src=x onerror=alert(1)>`,
      reviewedAt: uploadedAt,
    });

    expect(mail.subject).toBe(
      "Belgeniz reddedildi: transcript.pdf · Acme Consult",
    );
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).not.toContain("<img src=x");
    expect(mail.html).toContain(
      "Gerekçe:</strong> blurry &lt;img src=x onerror=alert(1)&gt;",
    );
    expect(mail.html).toContain(`Danışmanınız <strong`);
    expect(mail.html).toContain("reddetti");
    expect(mail.html).toContain("#b91c1c");
    expect(mail.html).toContain("Panelde yeniden yükle");
    expect(mail.text).toContain("Gerekçe: blurry <img src=x onerror=alert(1)>");
    expect(mail.text).toContain("İnceleme: 1 Mart 2026 10:30");
  });

  it("accepted: drops the reason and uses the success colour", async () => {
    const { documentReviewedForStudentEmail } = await loadTemplates();
    const mail = documentReviewedForStudentEmail({
      ...base,
      reviewerName: "Dan",
      reviewStatus: "accepted",
      reason: "should not be shown",
    });

    expect(mail.subject).toBe(
      "Belgeniz onaylandı: transcript.pdf · Acme Consult",
    );
    expect(mail.html).not.toContain("should not be shown");
    expect(mail.text).not.toContain("should not be shown");
    expect(mail.html).toContain("#15803d");
    expect(mail.text).toContain("Sonuç: Onaylandı");
    expect(mail.text).toContain("İnceleyen danışman: Dan");
    expect(mail.html).toContain("Panelde görüntüle");
  });

  it("admin variant keeps the reviewer anonymous", async () => {
    const { documentReviewedByAdminForStudentEmail } = await loadTemplates();
    const mail = documentReviewedByAdminForStudentEmail({
      ...base,
      reviewStatus: "rejected",
    });

    expect(mail.html).toContain("Belgeniz incelendi ve reddedildi.");
    expect(mail.html).not.toContain("Danışmanınız <strong");
    expect(mail.text).not.toContain("İnceleyen danışman");
    expect(mail.text).not.toContain("Gerekçe");
  });
});

describe("language", () => {
  const when = new Date("2026-03-05T10:30:00Z");

  it("keeps Turkish by default, including dates", async () => {
    const t = await loadTemplates();
    const mail = t.documentUploadedForStudentEmail({
      documentName: "x.pdf",
      documentTypeName: "Pass",
      uploaderName: "Ayşe",
      url,
      uploadedAt: when,
    });
    expect(mail.html).toContain('<html lang="tr">');
    expect(mail.text).toContain("5 Mart 2026");
  });

  it("renders the recipient's German in all seven e-mails with German dates", async () => {
    const t = await loadTemplates();
    const base = {
      locale: "de",
      recipientName: "Max",
      documentName: "x.pdf",
      documentTypeName: "Pass",
      url,
    };
    const mails = [
      t.verifyEmail({ url, name: "Max", locale: "de" }),
      t.resetPasswordEmail({ url, name: "Max", locale: "de" }),
      t.documentUploadedForConsultantEmail({ ...base, uploaderName: "A" }),
      t.documentUploadedForStudentEmail({ ...base, uploaderName: "A" }),
      t.documentUploadedByAdminForStudentEmail(base),
      t.documentReviewedForStudentEmail({
        ...base,
        reviewerName: "B",
        reviewStatus: "rejected",
        reason: "unleserlich",
        reviewedAt: when,
      }),
      t.documentReviewedByAdminForStudentEmail({
        ...base,
        reviewStatus: "accepted",
      }),
    ];
    for (const m of mails) {
      expect(m.html).toContain('<html lang="de">');
      expect(m.html).toContain("Bitte antworten Sie nicht");
      expect(m.text).toContain("Guten Tag Max,");
      expect(m.html + m.text).not.toMatch(/Merhaba|Belge|doğrula|şifre/i);
    }
    expect(mails[5]!.text).toContain("5. März 2026");
    expect(mails[5]!.text).toContain("Begründung: unleserlich");
    expect(mails[0]!.subject).toContain("Bestätigen Sie Ihre E-Mail-Adresse");
  });

  it("uses the installation default when the user has no language", async () => {
    const t = await loadTemplates({ APP_DEFAULT_LANGUAGE: "de" });
    expect(t.verifyEmail({ url }).html).toContain('<html lang="de">');
    expect(t.verifyEmail({ url, locale: null }).html).toContain('lang="de"');
    expect(t.verifyEmail({ url, locale: "klingon" }).html).toContain(
      'lang="de"',
    );
    expect(t.verifyEmail({ url, locale: "tr" }).html).toContain('lang="tr"');
  });

  it("sends English users the Turkish copy until an English copy exists", async () => {
    const t = await loadTemplates();
    expect(t.verifyEmail({ url, locale: "en" }).html).toContain('lang="tr"');
  });
});
