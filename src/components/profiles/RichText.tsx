/**
 * Notes with formatting: bold, italic, underline, strike, headings, lists,
 * checklists, links, code and colour. Stored as a small subset of HTML that
 * is cleaned on the way in and out, so a note from an imported profile can
 * never run script or load anything.
 */
import { Bold, Code, Heading2, Highlighter, Italic, Link2, List, ListChecks, ListOrdered, Quote, RemoveFormatting, Strikethrough, Underline } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { askText } from "@/components/Prompt";
import { cx } from "@/components/ui";

const ALLOWED: Record<string, string[]> = {
  B: [],
  STRONG: [],
  I: [],
  EM: [],
  U: [],
  S: [],
  STRIKE: [],
  DEL: [],
  P: [],
  DIV: [],
  BR: [],
  H2: [],
  H3: [],
  UL: ["data-checklist"],
  OL: [],
  LI: ["data-checked"],
  A: ["href"],
  CODE: [],
  PRE: [],
  BLOCKQUOTE: [],
  MARK: [],
  SPAN: ["style"],
  FONT: ["color"],
};

function safeHref(href: string): string | null {
  const h = href.trim();
  return /^(https?:|mailto:|tel:)/i.test(h) ? h : null;
}

function safeStyle(style: string): string {
  // Only colours survive.
  return style
    .split(";")
    .map((d) => d.trim())
    .filter((d) => /^(color|background-color)\s*:\s*(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i.test(d))
    .join("; ");
}

function clean(node: Node, doc: Document): Node | null {
  if (node.nodeType === Node.TEXT_NODE) return doc.createTextNode(node.textContent ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "TEMPLATE", "SVG", "MATH", "IMG", "VIDEO", "AUDIO", "LINK", "META"].includes(tag)) return null;
  const children = Array.from(el.childNodes)
    .map((c) => clean(c, doc))
    .filter((c): c is Node => c !== null);
  if (!(tag in ALLOWED)) {
    // Unknown wrapper: keep its content.
    const frag = doc.createDocumentFragment();
    children.forEach((c) => frag.appendChild(c));
    return frag;
  }
  const out = doc.createElement(tag.toLowerCase());
  for (const attr of ALLOWED[tag]) {
    const v = el.getAttribute(attr);
    if (v === null) continue;
    if (attr === "href") {
      const h = safeHref(v);
      if (h) {
        out.setAttribute("href", h);
        out.setAttribute("rel", "noreferrer noopener");
        out.setAttribute("target", "_blank");
      }
    } else if (attr === "style") {
      const s = safeStyle(v);
      if (s) out.setAttribute("style", s);
    } else if (attr === "color") {
      if (/^#[0-9a-f]{3,8}$/i.test(v)) out.setAttribute("color", v);
    } else {
      out.setAttribute(attr, v === "true" ? "true" : v === "false" ? "false" : "");
    }
  }
  children.forEach((c) => out.appendChild(c));
  return out;
}

/** The allowed subset of `html`. */
export function sanitizeHtml(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const target = document.implementation.createHTMLDocument("");
  const wrap = target.createElement("div");
  Array.from(doc.body.childNodes).forEach((n) => {
    const c = clean(n, target);
    if (c) wrap.appendChild(c);
  });
  return wrap.innerHTML;
}

export function notesPlainText(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

function exec(cmd: string, value?: string) {
  // execCommand is old but every webview Tauri uses still supports it, and
  // it keeps the undo stack working.
  document.execCommand(cmd, false, value);
}

export function RichTextEditor({
  value,
  onChange,
  placeholder,
  readOnly,
  className,
}: {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  readOnly?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef<string>("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Only replace the DOM for outside changes, or the caret jumps.
    if (value !== last.current) {
      el.innerHTML = sanitizeHtml(value);
      last.current = value;
    }
  }, [value]);

  const emit = () => {
    const el = ref.current;
    if (!el) return;
    const html = sanitizeHtml(el.innerHTML);
    last.current = html;
    onChange(html);
  };

  const run = (cmd: string, v?: string) => {
    ref.current?.focus();
    exec(cmd, v);
    emit();
  };

  const toggleChecklist = () => {
    ref.current?.focus();
    exec("insertUnorderedList");
    const sel = window.getSelection();
    let node = sel?.anchorNode ?? null;
    while (node && node !== ref.current && (node as Element).tagName !== "UL") node = node.parentNode;
    if (node && node !== ref.current) {
      const ul = node as HTMLUListElement;
      if (ul.hasAttribute("data-checklist")) ul.removeAttribute("data-checklist");
      else {
        ul.setAttribute("data-checklist", "");
        ul.querySelectorAll("li").forEach((li) => li.hasAttribute("data-checked") || li.setAttribute("data-checked", "false"));
      }
    }
    emit();
  };

  const tools: { icon: typeof Bold; label: string; action: () => void }[] = [
    { icon: Bold, label: t("notes.bold"), action: () => run("bold") },
    { icon: Italic, label: t("notes.italic"), action: () => run("italic") },
    { icon: Underline, label: t("notes.underline"), action: () => run("underline") },
    { icon: Strikethrough, label: t("notes.strike"), action: () => run("strikeThrough") },
    { icon: Heading2, label: t("notes.heading"), action: () => run("formatBlock", "<h2>") },
    { icon: List, label: t("notes.bullets"), action: () => run("insertUnorderedList") },
    { icon: ListOrdered, label: t("notes.numbers"), action: () => run("insertOrderedList") },
    { icon: ListChecks, label: t("notes.checklist"), action: toggleChecklist },
    { icon: Quote, label: t("notes.quote"), action: () => run("formatBlock", "<blockquote>") },
    { icon: Code, label: t("notes.code"), action: () => run("formatBlock", "<pre>") },
    { icon: Highlighter, label: t("notes.highlight"), action: () => run("hiliteColor", "#fde68a") },
    {
      icon: Link2,
      label: t("notes.link"),
      action: () => {
        // Keep the selection: the dialog takes the focus away.
        const sel = window.getSelection();
        const range = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
        void askText(t("notes.linkPrompt"), { initial: "https://" }).then((url) => {
          if (!url || !safeHref(url)) return;
          ref.current?.focus();
          if (range) {
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
          run("createLink", url);
        });
      },
    },
    { icon: RemoveFormatting, label: t("notes.clear"), action: () => run("removeFormat") },
  ];

  return (
    <div className={cx("flex flex-col rounded-lg border border-line bg-panel", className)}>
      {!readOnly && (
        <div className="flex flex-wrap gap-0.5 border-b border-line p-1">
          {tools.map(({ icon: Icon, label, action }) => (
            <button
              key={label}
              type="button"
              title={label}
              aria-label={label}
              onMouseDown={(e) => e.preventDefault()}
              onClick={action}
              className="flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-panel-2 hover:text-fg"
            >
              <Icon size={14} />
            </button>
          ))}
        </div>
      )}
      <div
        ref={ref}
        role="textbox"
        aria-multiline="true"
        contentEditable={!readOnly}
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={emit}
        onBlur={emit}
        onClick={(e) => {
          // Tick a checklist item by clicking left of its text.
          const li = (e.target as HTMLElement).closest("ul[data-checklist] > li");
          if (li && e.nativeEvent.offsetX < 20) {
            li.setAttribute("data-checked", li.getAttribute("data-checked") === "true" ? "false" : "true");
            emit();
          }
          const a = (e.target as HTMLElement).closest("a");
          if (a && (e.ctrlKey || e.metaKey || readOnly)) {
            e.preventDefault();
            const href = a.getAttribute("href");
            if (href) void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(href));
          }
        }}
        onPaste={(e) => {
          // Paste as cleaned HTML.
          const html = e.clipboardData.getData("text/html");
          if (html) {
            e.preventDefault();
            exec("insertHTML", sanitizeHtml(html));
            emit();
          }
        }}
        className="rich-text min-h-32 flex-1 overflow-y-auto px-3 py-2 text-sm outline-none"
      />
    </div>
  );
}
