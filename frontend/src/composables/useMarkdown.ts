// composables/useMarkdown.ts
import {
  Marked,
  type Renderer,
  type Tokens,
} from "marked";
import hljs from "highlight.js/lib/core";
import markdownCssRaw from "@/assets/markdown.css?raw";
import hljsCssRaw from "highlight.js/styles/foundation.css?raw";
import styleCssRaw from "@/style.css?raw";
import { codeActionSvg } from "@/components/icons/codeActionIcons";
import { writeTextToClipboard } from "@/utils/clipboard";
import { markedCjkFriendlyStrong } from "@/utils/markdown/cjkFriendlyStrong";

// 导入语言包
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import java from "highlight.js/lib/languages/java";
import cpp from "highlight.js/lib/languages/cpp";
import c from "highlight.js/lib/languages/c";
import csharp from "highlight.js/lib/languages/csharp";
import php from "highlight.js/lib/languages/php";
import ruby from "highlight.js/lib/languages/ruby";
import go from "highlight.js/lib/languages/go";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import html from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import scss from "highlight.js/lib/languages/scss";
import json from "highlight.js/lib/languages/json";
import yaml from "highlight.js/lib/languages/yaml";
import bash from "highlight.js/lib/languages/bash";
import shell from "highlight.js/lib/languages/shell";
import markdown from "highlight.js/lib/languages/markdown";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import nginx from "highlight.js/lib/languages/nginx";
import powershell from "highlight.js/lib/languages/powershell";
import ini from "highlight.js/lib/languages/ini";
import apache from "highlight.js/lib/languages/apache";
import makefile from "highlight.js/lib/languages/makefile";
import perl from "highlight.js/lib/languages/perl";
import r from "highlight.js/lib/languages/r";
import swift from "highlight.js/lib/languages/swift";
import kotlin from "highlight.js/lib/languages/kotlin";
import scala from "highlight.js/lib/languages/scala";
import vbnet from "highlight.js/lib/languages/vbnet";
import lua from "highlight.js/lib/languages/lua";
import lisp from "highlight.js/lib/languages/lisp";
import dart from "highlight.js/lib/languages/dart";
import plaintext from "highlight.js/lib/languages/plaintext";

// 注册语言
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("java", java);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("c", c);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("php", php);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("go", go);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("html", html);
hljs.registerLanguage("vue", html);
hljs.registerLanguage("css", css);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("json", json);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("nginx", nginx);
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("apache", apache);
hljs.registerLanguage("makefile", makefile);
hljs.registerLanguage("perl", perl);
hljs.registerLanguage("r", r);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("scala", scala);
hljs.registerLanguage("vbnet", vbnet);
hljs.registerLanguage("lua", lua);
hljs.registerLanguage("lisp", lisp);
hljs.registerLanguage("dart", dart);
hljs.registerLanguage("plaintext", plaintext);

// 单例实例
let markedInstance: Marked | null = null;

/**
 * HTML 属性转义，防止 href 中含特殊字符导致注入
 */
function escapeHtmlAttribute(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * 全局点击事件委托：拦截 markdown 渲染的外部链接
 * 通过 data-url + 事件委托避免内联 onclick 注入风险
 * 链接打开方式由 workspacePreview 根据用户设置决定（内置浏览器 / 外部浏览器 / 每次询问）
 */
let linkClickHandlerInstalled = false;
function installLinkClickHandler(): void {
  if (linkClickHandlerInstalled || typeof document === "undefined") return;
  linkClickHandlerInstalled = true;
  document.addEventListener("click", (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const link = target.closest("a[data-url]") as HTMLAnchorElement | null;
    if (!link) return;
    const url = link.dataset.url;
    if (!url) return;
    e.preventDefault();
    // 动态导入避免循环依赖，且不影响首屏加载
    import("@/utils/workspacePreview").then(({ openLink }) => {
      openLink(url);
    });
  });
}

/**
 * 自定义渲染器类型
 */
interface CustomRenderer extends Renderer {
  table(token: Tokens.Table): string;
  code(token: Tokens.Code): string;
  link(token: Tokens.Link): string;
  image(token: Tokens.Image): string;
  html(token: Tokens.HTML | Tokens.Tag): string;
}

/**
 * Markdown 解析选项
 */
export interface MarkdownOptions {
  resolveImageUrl?: (src: string) => string;
  /** When true, raw HTML tags in markdown are escaped (displayed as text) instead of being rendered. */
  escapeHtml?: boolean;
  /**
   * 正文图片渲染：给了它就由调用方决定图片标记（路径解析 + 卡片 + 事件委托），
   * 否则退回普通 `<img>`。返回空串表示「该图片不渲染」（例如已被安全策略拒绝）。
   *
   * 注意 useMarkdown() 是模块单例，只有首次调用的 options 生效；需要独立上下文的
   * 消费方应当直接用 createMarkedInstance() 建自己的实例。
   */
  renderImage?: (image: { src: string; alt: string; title?: string }) => string;
}

/** 代码块超过该行数即折叠为 --gd-md-code-max-height 高度，出现底部展开条 */
const CODE_COLLAPSE_MIN_LINES = 12;

const copySvg = codeActionSvg('copy');
const wrapSvg = codeActionSvg('wrap');

const chevronSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M8 10.9 3.6 6.5l1-1L8 8.9l3.4-3.4 1 1z"/></svg>`;

/**
 * markdown 代码块头部三类操作（复制 / 折行切换 / 折叠展开）的统一委托处理。
 *
 * code renderer 只产出 markup，行为不在 HTML 里，因此每个 v-html 消费方都要挂一次点击
 * 委托。集中到这里，对话流与插件文档弹窗等才不会各写一份（或某处按了没反应）。
 * @param onCopyResult 复制结果回调：各消费方按自己的提示体系落地（toast / 静默）
 */
export function delegateMarkdownCodeClick(
  event: MouseEvent,
  onCopyResult?: (ok: boolean) => void,
): void {
  const target = event.target as HTMLElement | null;
  if (!target || typeof target.closest !== "function") return;
  const block = target.closest(".custom-code-block");
  if (!block) return;

  const copyBtn = target.closest(".copy-code-button") as HTMLElement | null;
  if (copyBtn) {
    const text = block.querySelector("code")?.textContent ?? "";
    // 与消息复制共用 IPC 优先的链路；桌面 Web Clipboard 会受 session 权限策略影响。
    void writeTextToClipboard(text).then((ok) => {
      if (ok) {
        // 图标自身给一次短暂强调色反馈
        copyBtn.classList.add("is-copied");
        setTimeout(() => copyBtn.classList.remove("is-copied"), 1200);
      }
      onCopyResult?.(ok);
    });
    return;
  }

  const wrapBtn = target.closest(".code-wrap-button") as HTMLElement | null;
  if (wrapBtn) {
    const wrapped = block.classList.toggle("is-wrap");
    wrapBtn.setAttribute("aria-pressed", wrapped ? "true" : "false");
    return;
  }

  const expandBtn = target.closest(".code-expand") as HTMLElement | null;
  if (expandBtn) {
    const expanded = block.classList.toggle("is-expanded");
    expandBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
}

/**
 * 创建 Marked 实例
 */
export function createMarkedInstance(options?: MarkdownOptions): Marked {
  const marked = new Marked(markedCjkFriendlyStrong);

  const renderer: Partial<CustomRenderer> = {
    table(table: Tokens.Table): string {
      let h = "<thead><tr>";
      table.header.forEach((header) => {
        h += `<th _align="${header.align || "left"}">${this.parser?.parseInline(header.tokens)}</th>`;
      });
      h += "</tr></thead><tbody>";

      table.rows.forEach((row) => {
        h += "<tr>";
        row.forEach((item) => {
          h += `<td _align="${item.align || "left"}">${this.parser?.parseInline(item.tokens)}</td>`;
        });
        h += "</tr>";
      });

      h += "</tbody>";
      return `<div class="custom-table-block"><table>${h}</table></div>`;
    },
    code(code: Tokens.Code): string {
      const rawLang = code.lang || "text";
      // fence 信息串来自模型输出：只允许类名字符集进入 class / 文案，避免属性逃逸
      const lang = rawLang.replace(/[^a-zA-Z0-9_+-]/g, "").toLowerCase() || "text";
      const lines = code.text.split("\n").length;
      // 折叠与否按行数判定：读 DOM 尺寸会在流式期反复触发强制布局
      const collapsible = lines > CODE_COLLAPSE_MIN_LINES;
      // 高亮放在 renderer 而不是 lex 的 walkTokens：块级缓存复用的稳定块不再重复跑
      // hljs（旧实现由 marked-highlight 在 lex 阶段高亮整篇所有代码块，缓存无法省掉）。
      const grammar = hljs.getLanguage(lang) ? lang : "plaintext";
      const highlighted = hljs.highlight(code.text, { language: grammar }).value;
      return `
        <div class="custom-code-block${collapsible ? " is-collapsible" : ""}">
          <div class="code-header">
            <span class="code-language">${lang}</span>
            <span class="code-actions">
              <button class="code-wrap-button" aria-pressed="false" title="切换折行">${wrapSvg}</button>
              <button class="copy-code-button" title="复制代码">${copySvg}</button>
            </span>
          </div>
          <div class="code-scroll"><pre class="hljs language-${lang}"><code class="hljs language-${lang}">${highlighted}</code></pre></div>
          ${collapsible ? `<button class="code-expand" aria-expanded="false" title="展开/收起代码块">${chevronSvg}</button>` : ""}
        </div>
      `;
    },
    link(token: Tokens.Link): string {
      const href = token.href;
      const title = token.title ? ` title="${token.title}"` : "";
      const text = this.parser?.parseInline(token.tokens) || token.text;

      // 检测是否为 Electron 环境
      const isElectron =
        typeof window !== "undefined" && window.electronAPI !== undefined;

      if (isElectron) {
        // Electron 环境：通过 data-url + 事件委托处理，避免内联 onclick 注入风险
        return `<a href="#" data-url="${escapeHtmlAttribute(href)}"${title}>${text}</a>`;
      } else {
        // Web 环境：使用 target="_blank" 和 rel 属性
        return `<a href="${href}"${title} target="_blank" rel="noopener noreferrer">${text}</a>`;
      }
    },
    image(token: Tokens.Image): string {
      const href = token.href;
      const text = token.text || "";
      const title = token.title ? ` title="${escapeHtmlAttribute(token.title)}"` : "";

      // 调用方接管图片渲染（正文卡片：工作目录解析 + 预览 + 失败重试）
      if (options?.renderImage) {
        return options.renderImage({ src: href, alt: text, title: token.title || undefined });
      }

      let resolvedUrl = href;

      // 如果有自定义图片路径解析函数，使用它
      if (options?.resolveImageUrl) {
        resolvedUrl = options.resolveImageUrl(href);
      }

      // src/alt 都来自模型输出，必须逐项转义（裸拼接会让引号提前结束属性）
      return `<img src="${escapeHtmlAttribute(resolvedUrl)}" alt="${escapeHtmlAttribute(text)}"${title} style="max-width: 100%;" />`;
    },
    html(token: Tokens.HTML | Tokens.Tag): string {
      if (options?.escapeHtml) {
        return token.text
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
      }
      return token.text;
    },
  };

  // 配置 marked 选项
  marked.use({
    breaks: true,
    gfm: true,
    async: false,
  });

  // 禁用 autolink - 通过覆盖 tokenizer
  marked.use({
    tokenizer: {
      url(_src: string) {
        // 返回 undefined 以禁用 URL 自动链接
        return undefined;
      },
    },
  });

  // 设置自定义渲染器
  marked.use({ renderer });

  return marked;
}

/**
 * Markdown 解析缓存
 */
type MarkdownCache = Map<string, string>

/**
 * useMarkdown 返回值类型
 */
export interface UseMarkdownReturn {
  parseMarkdown: (content: string) => string;
  marked: Marked;
}

/**
 * Markdown 解析 Composable
 */
export function useMarkdown(options?: MarkdownOptions): UseMarkdownReturn {
  if (!markedInstance) {
    markedInstance = createMarkedInstance({ ...options, escapeHtml: true });
  }
  installLinkClickHandler();

  const parseMarkdown = (content: string): string => {
    if (!content?.trim()) return "";

    try {
      const result = markedInstance!.parse(content.trim());
      // parse 可能返回 Promise（异步模式），但我们使用同步模式
      return typeof result === "string" ? result : content;
    } catch (error) {
      console.error("Markdown 解析错误:", error);
      return content;
    }
  };

  // 带缓存的解析（优化性能）
  const cache: MarkdownCache = new Map();
  const parseWithCache = (content: string): string => {
    if (!content) return "";

    const cacheKey =
      content.length < 1000
        ? content
        : content.substring(0, 1000) + content.length.toString();

    if (cache.has(cacheKey)) {
      return cache.get(cacheKey)!;
    }

    const result = parseMarkdown(content);

    // 限制缓存大小
    if (cache.size > 50) {
      const firstKey = cache.keys().next().value;
      if (firstKey) {
        cache.delete(firstKey);
      }
    }

    cache.set(cacheKey, result);
    return result;
  };

  return {
    parseMarkdown: parseWithCache,
    marked: markedInstance,
  };
}

export default useMarkdown;

/**
 * 构建用于 iframe srcdoc 的完整 HTML 文档
 * 通过 <base> 标签让浏览器原生解析所有相对路径（markdown 语法 + 内嵌 HTML <img>）
 *
 * @param html 已由 marked.parse() 渲染的 HTML 内容
 * @param baseUrl <base href> 值，指向工作目录对应的资源端点
 * @param isDark 是否暗色模式
 * @param extraCss 追加到 head 末尾的额外样式（可选）。知识库预览用它注入
 *   "与对话区一致"的滚动条样式：iframe 内的滚动条是 Chromium 默认样式，
 *   不注入的话位置/宽度/显隐行为都和 `.scroll-container` 不一样。
 * @param workspaceNonce 工作区文档独有的随机值。只允许内置脚本转发用户的链接操作，
 *   不允许 Markdown 内嵌脚本或 iframe 导航后的其它页面伪造打开请求。
 */
export function buildMarkdownSrcDoc(
  html: string,
  baseUrl: string,
  isDark: boolean,
  extraCss = '',
  workspaceNonce = '',
): string {
  const nonce = escapeHtmlAttribute(workspaceNonce);
  return `<!DOCTYPE html><html class="${isDark ? "dark" : ""}"><head>
<meta charset="utf-8">
${nonce ? `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'">` : ''}
<base href="${escapeHtmlAttribute(baseUrl)}">
<style>${styleCssRaw}</style>
<style>${markdownCssRaw}</style>
<style>${hljsCssRaw}</style>
<style>
body::before{display:none;}
body::after{display:none;}
html,body{
  background: transparent !important;
}
  *{
    border:none;
    padding:0;
    margin:0;
  }

</style>
<style>:root{html,body{margin:0;padding:0;font-size:var(--gd-md-font-size);color:var(--gd-color-text);}.markdown-text{max-width:var(--gd-chat-column-width);margin:0 auto;}</style>
${extraCss ? `<style>${extraCss}</style>` : ""}
</head>
<body style="padding:16px;overflow-x:auto;overflow-y:auto;height:100%;">
<script${nonce ? ` nonce="${nonce}"` : ''}>
(function(){
  var workspaceNonce = document.currentScript.nonce;
  // 使用原始属性，禁止把 <base> 中的预览票据拼进链接或右键菜单。
  function linkUrl(target){
    var link = target.closest('a[data-url],a[href]');
    return link && (link.dataset.url || link.getAttribute('href'));
  }
  // 代码块头部操作：复制 / 折行切换 / 展开收起（与主界面同一套 class 约定）
  document.addEventListener('click', function(e){
    var block = e.target.closest('.custom-code-block');
    if(!block) return;
    if(e.target.closest('.copy-code-button')){
      var code = block.querySelector('code');
      if(code && navigator.clipboard){
        navigator.clipboard.writeText(code.textContent || '').catch(function(){});
      }
      return;
    }
    if(e.target.closest('.code-wrap-button')){
      var wrapBtn = e.target.closest('.code-wrap-button');
      var on = block.classList.toggle('is-wrap');
      wrapBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      return;
    }
    if(e.target.closest('.code-expand')){
      var expanded = block.classList.toggle('is-expanded');
      e.target.closest('.code-expand').setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }
  });
  // 链接点击 → postMessage 通知父页面
  document.addEventListener('click', function(e){
    var url = linkUrl(e.target);
    if(url == null) return;
    e.preventDefault();
    if(workspaceNonce && (!e.isTrusted || e.button !== 0)) return;
    if(url && url !== '#'){
      parent.postMessage({ type: 'md-preview-link', url: url, nonce: workspaceNonce }, '*');
    }
  });
  // 选区追踪：mouseup/keyup 时发送选中文本
  function sendSelection(){
    var sel = window.getSelection();
    var text = sel ? sel.toString() : '';
    parent.postMessage({ type: 'md-preview-selection', text: text }, '*');
  }
  document.addEventListener('mouseup', sendSelection);
  document.addEventListener('keyup', sendSelection);
  // 右键菜单 → 通知父页面（携带选区文本、坐标及原始链接）
  document.addEventListener('contextmenu', function(e){
    if(workspaceNonce){
      e.preventDefault();
      if(!e.isTrusted) return;
    }
    var sel = window.getSelection();
    var text = sel ? sel.toString() : '';
    parent.postMessage({ type: 'md-preview-contextmenu', text: text, x: e.clientX, y: e.clientY,
      url: workspaceNonce ? linkUrl(e.target) : null, nonce: workspaceNonce }, '*');
  });
  // iframe 内的点击/滚动不会冒泡到父页面，父页面上的右键菜单因此点不掉；
  // 捕获阶段上报，让父页面在用户于预览区内操作时关闭菜单。
  // 右键（button===2）不上报：它随后会触发 contextmenu 打开菜单，避免与打开顺序互相打架。
  document.addEventListener('mousedown', function(e){
    if (e.button === 2) return;
    parent.postMessage({ type: 'md-preview-dismiss-menu' }, '*');
  }, true);
  // 滚动位置上报（capture 阶段）：iframe 文档被 srcdoc 更新整体重建后，
  // 父页面凭此记录，在 load 后下发恢复，避免外部修改/手动刷新时滚动条跳回顶部；
  // 同时沿用原职责——滚动时通知父页面关闭右键菜单
  var se = document.scrollingElement;
  if (se) {
    document.addEventListener('scroll', function(){
      parent.postMessage({ type: 'md-preview-dismiss-menu' }, '*');
      parent.postMessage({ type: 'md-preview-scroll', top: se.scrollTop, height: se.scrollHeight }, '*');
    }, true);
    // 父页面在 iframe load 后下发：按新旧文档高度比例换算，内容增删时保持相对位置，
    // 浏览器会把超出范围的值 clamp 到合法区间
    window.addEventListener('message', function(e){
      var d = e.data;
      if (!d || d.type !== 'md-preview-restore-scroll') return;
      var target = d.height > 0 && d.height !== se.scrollHeight
        ? d.top * se.scrollHeight / d.height
        : d.top;
      se.scrollTop = target;
    });
  }
})();
<\/script>
<div class="markdown-text">
${html}
</div>
</body></html>`;
}

/**
 * 预览专用 Markdown 解析 Composable
 * 每次调用创建独立的 Marked 实例
 * 用于 WorkspaceSidebar 文件预览场景（配合 buildMarkdownSrcDoc + <base> 标签）
 */
export function usePreviewMarkdown(): UseMarkdownReturn {
  const instance = createMarkedInstance();
  installLinkClickHandler();

  const parseMarkdown = (content: string): string => {
    if (!content?.trim()) return "";

    try {
      const result = instance.parse(content.trim());
      return typeof result === "string" ? result : content;
    } catch (error) {
      console.error("Markdown 解析错误:", error);
      return content;
    }
  };

  const cache: MarkdownCache = new Map();
  const parseWithCache = (content: string): string => {
    if (!content) return "";

    const cacheKey =
      content.length < 1000
        ? content
        : content.substring(0, 1000) + content.length.toString();

    if (cache.has(cacheKey)) {
      return cache.get(cacheKey)!;
    }

    const result = parseMarkdown(content);

    if (cache.size > 50) {
      const firstKey = cache.keys().next().value;
      if (firstKey) {
        cache.delete(firstKey);
      }
    }

    cache.set(cacheKey, result);
    return result;
  };

  return {
    parseMarkdown: parseWithCache,
    marked: instance,
  };
}
