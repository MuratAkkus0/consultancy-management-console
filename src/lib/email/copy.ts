import type { Locale } from "../locale.js";

// All user-facing e-mail wording, one block per language. Placeholders that
// carry HTML take already-escaped input (see templates.ts).
export interface DocumentSentence {
  subjectLead: string;
  heading: string;
  sentenceHtml: (uploaderNameHtml: string) => string;
  sentenceText: string;
  uploaderLabel?: string;
  actionLabel: string;
  footnoteHtml: string;
  footnoteText: string;
}

export interface EmailCopy {
  htmlLang: string;
  dateLocale: string;
  greeting: (name?: string) => string;
  autoNotice: string;
  writeToSupport: (emailHtml: string) => string;
  buttonFallback: string;
  resetPassword: {
    subject: (brand: string) => string;
    title: string;
    preheader: (hours: number) => string;
    heading: string;
    textLines: (brand: string, hours: number) => string[];
    bodyHtml: string;
    action: string;
    footnoteHtml: (hours: number, labelStyle: string) => string;
  };
  verify: {
    subject: (brand: string) => string;
    title: string;
    preheader: string;
    heading: string;
    textLines: (brand: string, hours: number) => string[];
    bodyHtml: (brandHtml: string) => [string, string];
    action: string;
    footnote: (hours: number) => string;
  };
  doc: {
    document: string;
    documentType: string;
    uploaded: string;
    toPanel: string;
    consultant: DocumentSentence;
    student: DocumentSentence;
    adminStudent: DocumentSentence;
  };
  review: {
    accepted: string;
    rejected: string;
    headingAccepted: string;
    headingRejected: string;
    tailAccepted: string;
    tailRejected: string;
    leadNamed: (
      reviewerHtml: string,
      accepted: boolean,
      tail: string,
    ) => string;
    leadAnon: (accepted: boolean, tail: string) => string;
    result: string;
    reviewer: string;
    reviewedAt: string;
    reason: string;
    actionAccepted: string;
    actionRejected: string;
    footnoteTextAccepted: string;
    footnoteTextRejected: string;
    footnoteHtmlAccepted: string;
    footnoteHtmlRejected: string;
  };
}

const tr: EmailCopy = {
  htmlLang: "tr",
  dateLocale: "tr-TR",
  greeting: (name) => (name ? `Merhaba ${name.trim()},` : "Merhaba,"),
  autoNotice:
    "Bu otomatik bir bilgilendirme e-postasıdır, lütfen yanıtlamayın.",
  writeToSupport: (e) => `Sorularınız için ${e} adresine yazabilirsiniz.`,
  buttonFallback:
    "Buton çalışmazsa bu bağlantıyı tarayıcınızın adres çubuğuna kopyalayın:",
  resetPassword: {
    subject: (b) => `Şifre sıfırlama isteği · ${b}`,
    title: "Şifre sıfırlama isteği",
    preheader: (h) => `Şifrenizi ${h} saat içinde sıfırlayabilirsiniz.`,
    heading: "Şifrenizi sıfırlayın",
    textLines: (b, h) => [
      `${b} hesabınız için bir şifre sıfırlama isteği aldık.`,
      "Yeni şifrenizi belirlemek için aşağıdaki bağlantıyı açın:",
      "",
      "{url}",
      "",
      `Bu bağlantı güvenliğiniz için ${h} saat sonra geçersiz olur ve yalnızca bir kez kullanılabilir.`,
      "Bu isteği siz yapmadıysanız bu e-postayı yok sayabilirsiniz; şifreniz değişmeden kalır.",
    ],
    bodyHtml:
      "Hesabınız için bir şifre sıfırlama isteği aldık. Yeni şifrenizi belirlemek için aşağıdaki butona tıklayın.",
    action: "Şifremi sıfırla",
    footnoteHtml: (h, s) =>
      `<strong style="${s}">Güvenlik notu:</strong> Bu bağlantı ${h} saat sonra geçersiz olur ve yalnızca bir kez kullanılabilir. Bu isteği siz yapmadıysanız e-postayı yok sayabilirsiniz — şifreniz değişmeden kalır.`,
  },
  verify: {
    subject: (b) => `E-posta adresinizi doğrulayın · ${b}`,
    title: "E-posta adresinizi doğrulayın",
    preheader: "Hesabınızı etkinleştirmek için tek bir adım kaldı.",
    heading: "E-posta adresinizi doğrulayın",
    textLines: (b, h) => [
      `${b}: hoş geldiniz.`,
      "Hesabınızı etkinleştirmek için e-posta adresinizi aşağıdaki bağlantıdan doğrulayın:",
      "",
      "{url}",
      "",
      `Bu bağlantı ${h} saat boyunca geçerlidir.`,
      "Bu hesabı siz oluşturmadıysanız bu e-postayı yok sayabilirsiniz.",
    ],
    bodyHtml: (b) => [
      `${b}'ye hoş geldiniz. Yurt dışı eğitim yolculuğunuza başlamak için son bir adım kaldı.`,
      "Hesabınızı etkinleştirmek için aşağıdaki butona tıklayarak e-posta adresinizi doğrulayın.",
    ],
    action: "E-postamı doğrula",
    footnote: (h) =>
      `Bu bağlantı ${h} saat boyunca geçerlidir. Bu hesabı siz oluşturmadıysanız bu e-postayı yok sayabilirsiniz.`,
  },
  doc: {
    document: "Belge",
    documentType: "Belge türü",
    uploaded: "Yüklenme",
    toPanel: "Panele gitmek için:",
    consultant: {
      subjectLead: "Öğrenciniz yeni bir belge yükledi",
      heading: "Yeni bir belge yüklendi",
      sentenceHtml: (name) =>
        `Öğrenciniz ${name} yeni bir belge yükledi. Belgeyi panelinizden inceleyebilirsiniz.`,
      sentenceText:
        "Öğrencilerinizden biri yeni bir belge yükledi. Belgeyi panelinizden inceleyebilirsiniz.",
      uploaderLabel: "Öğrenci",
      actionLabel: "Panelde incele",
      footnoteHtml:
        "Belgeyi inceledikten sonra panelden onaylayabilir ya da reddedebilirsiniz. Öğrenci, belgenin inceleme durumunu kendi hesabından takip eder.",
      footnoteText:
        "Belgeyi inceledikten sonra panelden onaylayabilir ya da reddedebilirsiniz.",
    },
    student: {
      subjectLead: "Hesabınıza yeni bir belge eklendi",
      heading: "Hesabınıza yeni bir belge eklendi",
      sentenceHtml: (name) =>
        `Danışmanınız ${name} hesabınıza yeni bir belge ekledi. Belgeyi hesabınızdan görüntüleyebilir ve indirebilirsiniz.`,
      sentenceText:
        "Danışmanınız hesabınıza yeni bir belge ekledi. Belgeyi hesabınızdan görüntüleyebilir ve indirebilirsiniz.",
      uploaderLabel: "Yükleyen danışman",
      actionLabel: "Panelde görüntüle",
      footnoteHtml:
        "Belge, hesabınızdaki belgeler bölümünde listelenir. Bu belgeyle ilgili bir sorunuz varsa danışmanınıza panelden mesaj gönderebilirsiniz.",
      footnoteText:
        "Belge, hesabınızdaki belgeler bölümünde listelenir. Sorularınızı danışmanınıza panelden iletebilirsiniz.",
    },
    adminStudent: {
      subjectLead: "Hesabınıza yeni bir belge eklendi",
      heading: "Hesabınıza yeni bir belge eklendi",
      sentenceHtml: () =>
        "Hesabınıza yeni bir belge eklendi. Belgeyi hesabınızdan görüntüleyebilir ve indirebilirsiniz.",
      sentenceText:
        "Hesabınıza yeni bir belge eklendi. Belgeyi hesabınızdan görüntüleyebilir ve indirebilirsiniz.",
      actionLabel: "Panelde görüntüle",
      footnoteHtml:
        "Belge, hesabınızdaki belgeler bölümünde listelenir. Bu belgeyle ilgili bir sorunuz varsa danışmanınıza panelden mesaj gönderebilirsiniz.",
      footnoteText:
        "Belge, hesabınızdaki belgeler bölümünde listelenir. Sorularınızı danışmanınıza panelden iletebilirsiniz.",
    },
  },
  review: {
    accepted: "Onaylandı",
    rejected: "Reddedildi",
    headingAccepted: "Belgeniz onaylandı",
    headingRejected: "Belgeniz reddedildi",
    tailAccepted: "Bu belge için başka bir işlem yapmanıza gerek yok.",
    tailRejected: "Belgeyi düzeltip yeniden yükleyebilirsiniz.",
    leadNamed: (r, a, tail) =>
      `Danışmanınız ${r} belgenizi inceledi ve ${a ? "onayladı" : "reddetti"}. ${tail}`,
    leadAnon: (a, tail) =>
      `Belgeniz incelendi ve ${a ? "onaylandı" : "reddedildi"}. ${tail}`,
    result: "Sonuç",
    reviewer: "İnceleyen danışman",
    reviewedAt: "İnceleme",
    reason: "Gerekçe",
    actionAccepted: "Panelde görüntüle",
    actionRejected: "Panelde yeniden yükle",
    footnoteTextAccepted: "Onaylanan belgeler başvuru dosyanızda kullanılır.",
    footnoteTextRejected:
      "Belgeyi düzelttikten sonra aynı belge türü için yeni bir yükleme yapabilirsiniz.",
    footnoteHtmlAccepted:
      "Onaylanan belgeler başvuru dosyanızda kullanılır. Belgenin güncel bir sürümü gerekirse danışmanınız sizi bilgilendirir.",
    footnoteHtmlRejected:
      "Belgeyi düzelttikten sonra aynı belge türü için yeni bir yükleme yapabilirsiniz. Neyin eksik olduğundan emin değilseniz danışmanınıza panelden mesaj gönderebilirsiniz.",
  },
};

// Formal "Sie". Pilot wording: a native speaker should check it before launch (AKK-995 P6).
const de: EmailCopy = {
  htmlLang: "de",
  dateLocale: "de-DE",
  greeting: (name) => (name ? `Guten Tag ${name.trim()},` : "Guten Tag,"),
  autoNotice:
    "Dies ist eine automatische Benachrichtigung. Bitte antworten Sie nicht auf diese E-Mail.",
  writeToSupport: (e) => `Bei Fragen erreichen Sie uns unter ${e}.`,
  buttonFallback:
    "Falls die Schaltfläche nicht funktioniert, kopieren Sie diesen Link in die Adresszeile Ihres Browsers:",
  resetPassword: {
    subject: (b) => `Anfrage zum Zurücksetzen des Passworts · ${b}`,
    title: "Anfrage zum Zurücksetzen des Passworts",
    preheader: (h) =>
      `Sie können Ihr Passwort innerhalb von ${h} ${h === 1 ? "Stunde" : "Stunden"} zurücksetzen.`,
    heading: "Passwort zurücksetzen",
    textLines: (b, h) => [
      `Wir haben eine Anfrage zum Zurücksetzen des Passworts für Ihr Konto bei ${b} erhalten.`,
      "Öffnen Sie den folgenden Link, um ein neues Passwort festzulegen:",
      "",
      "{url}",
      "",
      `Aus Sicherheitsgründen läuft dieser Link nach ${h} ${h === 1 ? "Stunde" : "Stunden"} ab und kann nur einmal verwendet werden.`,
      "Wenn Sie diese Anfrage nicht gestellt haben, können Sie diese E-Mail ignorieren; Ihr Passwort bleibt unverändert.",
    ],
    bodyHtml:
      "Wir haben eine Anfrage zum Zurücksetzen des Passworts für Ihr Konto erhalten. Klicken Sie auf die folgende Schaltfläche, um ein neues Passwort festzulegen.",
    action: "Passwort zurücksetzen",
    footnoteHtml: (h, s) =>
      `<strong style="${s}">Sicherheitshinweis:</strong> Dieser Link läuft nach ${h} ${h === 1 ? "Stunde" : "Stunden"} ab und kann nur einmal verwendet werden. Wenn Sie diese Anfrage nicht gestellt haben, können Sie die E-Mail ignorieren — Ihr Passwort bleibt unverändert.`,
  },
  verify: {
    subject: (b) => `Bestätigen Sie Ihre E-Mail-Adresse · ${b}`,
    title: "Bestätigen Sie Ihre E-Mail-Adresse",
    preheader: "Nur noch ein Schritt, um Ihr Konto zu aktivieren.",
    heading: "Bestätigen Sie Ihre E-Mail-Adresse",
    textLines: (b, h) => [
      `${b}: Willkommen.`,
      "Bestätigen Sie Ihre E-Mail-Adresse über den folgenden Link, um Ihr Konto zu aktivieren:",
      "",
      "{url}",
      "",
      `Dieser Link ist ${h} ${h === 1 ? "Stunde" : "Stunden"} lang gültig.`,
      "Wenn Sie dieses Konto nicht erstellt haben, können Sie diese E-Mail ignorieren.",
    ],
    bodyHtml: (b) => [
      `Willkommen bei ${b}. Nur noch ein Schritt, dann können Sie Ihre Reise zum Auslandsstudium beginnen.`,
      "Klicken Sie auf die folgende Schaltfläche, um Ihre E-Mail-Adresse zu bestätigen und Ihr Konto zu aktivieren.",
    ],
    action: "E-Mail-Adresse bestätigen",
    footnote: (h) =>
      `Dieser Link ist ${h} ${h === 1 ? "Stunde" : "Stunden"} lang gültig. Wenn Sie dieses Konto nicht erstellt haben, können Sie diese E-Mail ignorieren.`,
  },
  doc: {
    document: "Dokument",
    documentType: "Dokumenttyp",
    uploaded: "Hochgeladen",
    toPanel: "Zum Portal:",
    consultant: {
      subjectLead: "Ihr Student hat ein neues Dokument hochgeladen",
      heading: "Neues Dokument hochgeladen",
      sentenceHtml: (name) =>
        `Ihr Student ${name} hat ein neues Dokument hochgeladen. Sie können es in Ihrem Portal prüfen.`,
      sentenceText:
        "Einer Ihrer Studenten hat ein neues Dokument hochgeladen. Sie können es in Ihrem Portal prüfen.",
      uploaderLabel: "Student",
      actionLabel: "Im Portal prüfen",
      footnoteHtml:
        "Nach der Prüfung können Sie das Dokument im Portal bestätigen oder ablehnen. Der Student sieht den Prüfstatus in seinem eigenen Konto.",
      footnoteText:
        "Nach der Prüfung können Sie das Dokument im Portal bestätigen oder ablehnen.",
    },
    student: {
      subjectLead: "Ihrem Konto wurde ein neues Dokument hinzugefügt",
      heading: "Ihrem Konto wurde ein neues Dokument hinzugefügt",
      sentenceHtml: (name) =>
        `Ihr Berater ${name} hat Ihrem Konto ein neues Dokument hinzugefügt. Sie können es in Ihrem Konto ansehen und herunterladen.`,
      sentenceText:
        "Ihr Berater hat Ihrem Konto ein neues Dokument hinzugefügt. Sie können es in Ihrem Konto ansehen und herunterladen.",
      uploaderLabel: "Hochgeladen von (Berater)",
      actionLabel: "Im Portal ansehen",
      footnoteHtml:
        "Das Dokument wird im Bereich „Dokumente“ Ihres Kontos aufgeführt. Bei Fragen zu diesem Dokument können Sie Ihrem Berater im Portal eine Nachricht senden.",
      footnoteText:
        "Das Dokument wird im Bereich „Dokumente“ Ihres Kontos aufgeführt. Fragen können Sie Ihrem Berater im Portal stellen.",
    },
    adminStudent: {
      subjectLead: "Ihrem Konto wurde ein neues Dokument hinzugefügt",
      heading: "Ihrem Konto wurde ein neues Dokument hinzugefügt",
      sentenceHtml: () =>
        "Ihrem Konto wurde ein neues Dokument hinzugefügt. Sie können es in Ihrem Konto ansehen und herunterladen.",
      sentenceText:
        "Ihrem Konto wurde ein neues Dokument hinzugefügt. Sie können es in Ihrem Konto ansehen und herunterladen.",
      actionLabel: "Im Portal ansehen",
      footnoteHtml:
        "Das Dokument wird im Bereich „Dokumente“ Ihres Kontos aufgeführt. Bei Fragen zu diesem Dokument können Sie Ihrem Berater im Portal eine Nachricht senden.",
      footnoteText:
        "Das Dokument wird im Bereich „Dokumente“ Ihres Kontos aufgeführt. Fragen können Sie Ihrem Berater im Portal stellen.",
    },
  },
  review: {
    accepted: "Bestätigt",
    rejected: "Abgelehnt",
    headingAccepted: "Ihr Dokument wurde bestätigt",
    headingRejected: "Ihr Dokument wurde abgelehnt",
    tailAccepted: "Für dieses Dokument ist nichts weiter zu tun.",
    tailRejected: "Sie können das Dokument korrigieren und erneut hochladen.",
    leadNamed: (r, a, tail) =>
      `Ihr Berater ${r} hat Ihr Dokument geprüft und ${a ? "bestätigt" : "abgelehnt"}. ${tail}`,
    leadAnon: (a, tail) =>
      `Ihr Dokument wurde geprüft und ${a ? "bestätigt" : "abgelehnt"}. ${tail}`,
    result: "Ergebnis",
    reviewer: "Prüfender Berater",
    reviewedAt: "Prüfung",
    reason: "Begründung",
    actionAccepted: "Im Portal ansehen",
    actionRejected: "Im Portal erneut hochladen",
    footnoteTextAccepted:
      "Bestätigte Dokumente werden in Ihrer Bewerbungsakte verwendet.",
    footnoteTextRejected:
      "Nach der Korrektur können Sie für denselben Dokumenttyp erneut hochladen.",
    footnoteHtmlAccepted:
      "Bestätigte Dokumente werden in Ihrer Bewerbungsakte verwendet. Falls eine aktuelle Version des Dokuments nötig ist, informiert Sie Ihr Berater.",
    footnoteHtmlRejected:
      "Nach der Korrektur können Sie für denselben Dokumenttyp erneut hochladen. Wenn Sie unsicher sind, was fehlt, können Sie Ihrem Berater im Portal eine Nachricht senden.",
  },
};

// English users still receive Turkish until an English copy exists; the
// resolver is the one place to change when it does.
const copies: Record<Locale, EmailCopy> = { tr, en: tr, de };

export const emailCopy = (locale: Locale): EmailCopy => copies[locale];
