/** Code that drives a profile, filled in with the API's address and token. */
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, cx, IconButton, Select } from "@/components/ui";
import { PLAYWRIGHT_LINE, sample, SAMPLE_LANGS, type SampleInput, type SampleLang } from "@/lib/automation";

let lastLang: SampleLang = "python";
const MASK = "••••••••••••";

export function CodeSamples({ input, className }: { input: SampleInput; className?: string }) {
  const { t } = useTranslation();
  const [lang, setLangState] = useState<SampleLang>(lastLang);
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState(false);
  const setLang = (l: SampleLang) => {
    lastLang = l;
    setLangState(l);
  };
  const code = sample(lang, input);
  const shown = reveal || !input.token ? code : code.split(input.token).join(MASK);
  const copy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const note =
    lang === "puppeteer" && input.engine !== "camouwolf"
      ? t("automation.samples.puppeteerWolfOnly")
      : lang === "puppeteer"
        ? t("automation.samples.puppeteerNote")
        : lang === "curl"
          ? t("automation.samples.curlNote")
          : t("automation.samples.versionNote", { version: PLAYWRIGHT_LINE });
  return (
    <div className={cx("flex min-w-0 flex-col gap-2", className)}>
      <div className="flex flex-wrap items-center gap-2">
        <Select<SampleLang>
          label={t("automation.samples.language")}
          value={lang}
          onChange={setLang}
          options={SAMPLE_LANGS.map((l) => ({ value: l, label: t(`automation.samples.langs.${l}`) }))}
        />
        <div className="flex-1" />
        {input.token && (
          <IconButton label={reveal ? t("automation.api.hideToken") : t("automation.api.showToken")} onClick={() => setReveal((x) => !x)}>
            {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
          </IconButton>
        )}
        <Button size="sm" onClick={() => void copy()}>
          {copied ? <Check size={13} /> : <Copy size={13} />}
          {copied ? t("automation.samples.copied") : t("automation.samples.copy")}
        </Button>
      </div>
      <p className={cx("text-xs", lang === "puppeteer" && input.engine !== "camouwolf" ? "text-warning" : "text-muted")}>{note}</p>
      <pre className="max-h-[420px] min-h-0 overflow-auto rounded-lg border border-line bg-panel-2 p-3 font-mono text-[12px] leading-relaxed [font-variant-ligatures:none] select-text">
        {shown}
      </pre>
    </div>
  );
}
