import MarkdownIt from 'markdown-it';
export { decodeMarkdownBytes, isValidMarkdownBytes } from './markdown-bytes.js';

// 仅放行显式外部 http(s) 与 mailto 链接；禁止 # 页内锚点，避免覆盖 SPA/Electron 窗口的 location.hash 路由状态。
const ALLOWED_LINK_PROTOCOL = /^(?:https?:\/\/|mailto:)/i;

const md = new MarkdownIt({
  html: false,
  breaks: true,
  typographer: true,
  linkify: false,
});

md.validateLink = (url) => ALLOWED_LINK_PROTOCOL.test(url.trim());

const defaultLinkOpen = md.renderer.rules.link_open
  ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = (token.attrGet('href') ?? '').trim();
  if (!ALLOWED_LINK_PROTOCOL.test(href)) {
    const hrefIndex = token.attrIndex('href');
    if (hrefIndex >= 0 && token.attrs) token.attrs.splice(hrefIndex, 1);
  } else if (/^https?:\/\//i.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

// 禁止在 Markdown 内通过图片标签发起任意外部网络请求或 javascript/data 协议加载。
md.renderer.rules.image = (tokens, idx) => {
  const alt = tokens[idx].content || '图片';
  return `<span class="md-image-placeholder">[${md.utils.escapeHtml(alt)}]</span>`;
};

/**
 * 严格禁用原始 HTML 与危险协议，安全渲染 Markdown 文本。
 * @param {string} source
 * @returns {string}
 */
export function renderSafeMarkdown(source) {
  if (typeof source !== 'string' || !source) return '';
  return md.render(source);
}
