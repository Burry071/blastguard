/** Copies a fix to the clipboard and says so. Falls back to a hidden textarea where the Clipboard API is blocked. */
import { useEffect, useRef, useState } from "react";
import { ghostButton } from "../ui.ts";
import { Check, CopyIcon } from "./Icons.tsx";

async function copyText(text: string): Promise<boolean> {
  try {
    // A clipboard write waiting on a permission prompt that never shows would leave the button silent, so it
    // gets one second before the fallback runs.
    await Promise.race([
      navigator.clipboard.writeText(text),
      new Promise((_, reject) => window.setTimeout(() => reject(new Error("clipboard timed out")), 1000)),
    ]);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  }
}

export function CopyButton({ text, label = "Copy fix" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const onClick = async () => {
    const copied = await copyText(text);
    setState(copied ? "copied" : "failed");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 1600);
  };

  return (
    <button type="button" onClick={onClick} className={`${ghostButton} ${state === "copied" ? "text-safe" : ""}`}>
      {state === "copied" ? <Check /> : <CopyIcon />}
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}</span>
    </button>
  );
}
