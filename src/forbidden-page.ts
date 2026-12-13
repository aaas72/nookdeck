import markSvg from "../docs/brand/nookdeck-mark.svg" with { type: "text" };
import { languageOfLocale, type Language } from "./i18n";

const TEXT: Record<Language, { title: string; lead: string; open: string; remote: string; back: string; lang: string }> = {
  en: {
    title: "Management page is only on the computer",
    lead: "For safety, Nookdeck's management page only opens on the computer it runs on.",
    open: "Open this address on that computer:",
    remote: "Managing it remotely? Run this on that computer for a one-time link:",
    back: "Back to the phone panel",
    lang: "en",
  },
  vi: {
    title: "Trang quản lý chỉ mở được trên máy tính",
    lead: "Vì an toàn, trang quản lý của Nookdeck chỉ mở được trên chính máy tính đang chạy nó.",
    open: "Hãy mở địa chỉ này trên máy tính đó:",
    remote: "Quản lý từ xa? Chạy lệnh này trên máy đó để lấy link mở khóa 1 lần:",
    back: "Quay lại bảng điều khiển trên điện thoại",
    lang: "vi",
  },
  zh: {
    title: "管理页面只能在电脑上打开",
    lead: "为了安全，Nookdeck 的管理页面只能在运行它的那台电脑上打开。",
    open: "请在那台电脑上打开此地址：",
    remote: "需要远程管理？在该电脑上运行此命令获取一次性解锁链接：",
    back: "返回手机控制面板",
    lang: "zh",
  },
  fr: {
    title: "La page de gestion ne s'ouvre que sur l'ordinateur",
    lead: "Par sécurité, la page de gestion de Nookdeck ne s'ouvre que sur l'ordinateur où il tourne.",
    open: "Ouvrez cette adresse sur cet ordinateur :",
    remote: "Vous le gérez à distance ? Exécutez cette commande sur cet ordinateur pour obtenir un lien à usage unique :",
    back: "Retour au panneau du téléphone",
    lang: "fr",
  },
  pt: {
    title: "A página de gerenciamento só abre no computador",
    lead: "Por segurança, a página de gerenciamento do Nookdeck só abre no computador em que ele está rodando.",
    open: "Abra este endereço nesse computador:",
    remote: "Gerenciando remotamente? Execute este comando nesse computador para obter um link de uso único:",
    back: "Voltar ao painel do celular",
    lang: "pt-BR",
  },
};

/** The language of the page: the saved theme language when there is one, else the browser's Accept-Language. */
export function pickLanguage(themeLanguage: unknown, acceptLanguage: string | null): Language {
  if (typeof themeLanguage === "string" && Object.hasOwn(TEXT, themeLanguage)) return themeLanguage as Language;
  return languageOfLocale((acceptLanguage ?? "").split(/[,;]/)[0]); // the first (preferred) language: fr-CA, pt-PT and pt-BR count too
}

/** A request for a page (not the JSON API) that the localhost guard refused. */
export function wantsPage(method: string, path: string): boolean {
  return (method === "GET" || method === "HEAD") && !path.startsWith("/api/");
}

/** The HTML 403 shown to a browser on another machine instead of raw JSON. */
export function forbiddenPage(port: number, lang: Language): string {
  const x = TEXT[lang];
  const p = Number(port) | 0;
  const url = `http://localhost:${p}/manage/`;
  const cmd = p === 7420 ? "nookdeck manage" : `nookdeck manage --port ${p}`;
  const mark = markSvg.replace(/<svg /, '<svg class="mark" aria-hidden="true" ');
  return `<!doctype html>
<html lang="${x.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${x.title} - Nookdeck</title>
<style>
  :root { color-scheme: dark; --bg: #0b0d10; --card: #12161b; --line: #232a32; --text: #e8edf2; --dim: #9aa6b2; --key: #22d3ee; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px 16px; background: var(--bg); color: var(--text); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 32px 28px; }
  .mark { width: 56px; height: 56px; display: block; margin-bottom: 20px; }
  h1 { margin: 0 0 10px; font-size: 22px; line-height: 1.25; letter-spacing: -0.01em; }
  p { margin: 0 0 18px; color: var(--dim); }
  code { display: block; margin: 0 0 22px; padding: 12px 14px; border-radius: 12px; background: #0b0d10; border: 1px solid var(--line); color: var(--key); font: 15px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; user-select: all; }
  a { color: var(--key); text-decoration: none; font-weight: 600; }
  a:hover, a:focus-visible { text-decoration: underline; }
</style>
</head>
<body>
<main>
${mark}
<h1>${x.title}</h1>
<p>${x.lead}</p>
<p>${x.open}</p>
<code>${url}</code>
<p>${x.remote}</p>
<code>${cmd}</code>
<a href="/">${x.back}</a>
</main>
</body>
</html>
`;
}
