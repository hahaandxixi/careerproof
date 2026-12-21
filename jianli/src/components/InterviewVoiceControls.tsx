"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { detectSpeechCapabilities, speechErrorMessage } from "@/lib/speech-practice";
import styles from "./InterviewPractice.module.css";

function cancelSpeech() {
  if (typeof window === "undefined") return;
  try { window.speechSynthesis?.cancel(); } catch { /* synthesis unavailable */ }
}

function ttsReady() {
  return typeof window !== "undefined"
    && typeof window.SpeechSynthesisUtterance === "function"
    && detectSpeechCapabilities().tts;
}

/** Read-aloud toggle for Chinese practice text. Always stops on unmount and when
 * the text it was reading changes, so a stale question is never left speaking. */
export function SpeechReadButton({ text, label, stopLabel = "停止朗读" }: {
  text: string; label: string; stopLabel?: string;
}) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [hint, setHint] = useState("");
  const utterance = useRef<SpeechSynthesisUtterance | null>(null);
  const lastText = useRef(text);
  const body = text.trim();

  useEffect(() => { setSupported(ttsReady()); }, []);

  useEffect(() => {
    if (lastText.current === text) return;
    lastText.current = text;
    cancelSpeech();
    utterance.current = null;
    setSpeaking(false);
  }, [text]);

  useEffect(() => () => {
    cancelSpeech();
    utterance.current = null;
  }, []);

  const stop = () => {
    cancelSpeech();
    utterance.current = null;
    setSpeaking(false);
  };

  const toggle = () => {
    if (speaking) { stop(); return; }
    if (!body) return;
    if (!ttsReady()) {
      setSupported(false);
      setHint("当前浏览器不支持语音朗读，可以直接阅读文字。");
      return;
    }
    cancelSpeech();
    const next = new SpeechSynthesisUtterance(body);
    next.lang = "zh-CN";
    next.rate = 1;
    next.onend = () => { if (utterance.current === next) { utterance.current = null; setSpeaking(false); } };
    next.onerror = (event: SpeechSynthesisErrorEvent) => {
      if (utterance.current !== next) return;
      utterance.current = null;
      setSpeaking(false);
      const code = String((event as unknown as { error?: string }).error ?? "");
      if (code && code !== "interrupted" && code !== "canceled") setHint("朗读中断了，请再点一次。");
    };
    try {
      utterance.current = next;
      window.speechSynthesis.speak(next);
      setSpeaking(true);
      setHint("");
    } catch {
      utterance.current = null;
      setSpeaking(false);
      setHint("朗读没有启动成功，请稍后重试。");
    }
  };

  if (supported === false) {
    return <span className={styles.voiceRow}>
      <span className={styles.voiceHint}>当前浏览器不支持语音朗读，可以直接阅读文字。</span>
    </span>;
  }

  return <span className={styles.voiceRow}>
    <button type="button" className={styles.readAloud} title={speaking ? stopLabel : label}
      aria-pressed={speaking} aria-label={speaking ? stopLabel : label} disabled={!body} onClick={toggle}>
      <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" stroke="currentColor"
        fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {speaking ? <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" /> : <>
          <path d="M3 9h4l5-4v14l-5-4H3z" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
        </>}
      </svg>
    </button>
    {!!hint && <span className={styles.voiceHint} role="status">{hint}</span>}
  </span>;
}

interface SpeechAlternativeLike { transcript: string }
interface SpeechResultLike { isFinal: boolean; length: number; [index: number]: SpeechAlternativeLike }
interface SpeechResultListLike { length: number; [index: number]: SpeechResultLike }
interface SpeechResultEventLike { resultIndex: number; results: SpeechResultListLike }
interface SpeechErrorEventLike { error?: string }
interface RecognitionLike {
  lang: string; continuous: boolean; interimResults: boolean; maxAlternatives: number;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: SpeechErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
}
type RecognitionConstructor = new () => RecognitionLike;

function recognitionConstructor(): RecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const host = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  const candidate = host.SpeechRecognition ?? host.webkitSpeechRecognition;
  return typeof candidate === "function" ? (candidate as RecognitionConstructor) : null;
}

/** zh-CN dictation into the answer box. Final segments are handed to the parent
 * one at a time; interim text is only previewed. Stops on disable and unmount. */
export function SpeechDictationButton({ disabled = false, onTranscript, onTextInput }: {
  disabled?: boolean;
  onTranscript: (transcript: string) => void;
  onTextInput: () => void;
}) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [hint, setHint] = useState("");
  const engine = useRef<RecognitionLike | null>(null);
  const listeningRef = useRef(false);
  const stoppingRef = useRef(false);
  const stopTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const transcript = useRef(onTranscript);
  const restarts = useRef(2);

  useEffect(() => { setSupported(detectSpeechCapabilities().stt); }, []);
  useEffect(() => { transcript.current = onTranscript; }, [onTranscript]);

  const release = useCallback((message = "") => {
    if (stopTimeoutRef.current) {
      clearTimeout(stopTimeoutRef.current);
      stopTimeoutRef.current = undefined;
    }
    const active = engine.current;
    engine.current = null;
    listeningRef.current = false;
    stoppingRef.current = false;
    setListening(false);
    setInterim("");
    if (message) setHint(message);
    if (!active) return;
    active.onresult = null;
    active.onerror = null;
    active.onend = null;
    try { active.abort(); } catch { /* already stopped */ }
  }, []);

  const stopGracefully = useCallback(() => {
    const active = engine.current;
    if (!active) { release(); return; }
    listeningRef.current = false;
    stoppingRef.current = true;
    setListening(false);
    try {
      active.stop();
      stopTimeoutRef.current = setTimeout(() => {
        if (engine.current === active && stoppingRef.current) release();
      }, 1200);
    } catch {
      release();
    }
  }, [release]);

  useEffect(() => { if (disabled) release(); }, [disabled, release]);

  useEffect(() => () => {
    if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current);
    const active = engine.current;
    engine.current = null;
    listeningRef.current = false;
    stoppingRef.current = false;
    if (!active) return;
    active.onresult = null;
    active.onerror = null;
    active.onend = null;
    try { active.abort(); } catch { /* already stopped */ }
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionConstructor();
    if (!Ctor) {
      setSupported(false);
      setHint("当前浏览器不支持语音输入，请手动输入回答。");
      return;
    }
    release();
    let next: RecognitionLike;
    try { next = new Ctor(); } catch {
      setHint(speechErrorMessage("unknown"));
      return;
    }
    next.lang = "zh-CN";
    next.continuous = true;
    next.interimResults = true;
    next.maxAlternatives = 1;
    next.onresult = event => {
      let finalText = "";
      let pending = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const piece = result?.[0]?.transcript ?? "";
        if (result?.isFinal) finalText += piece;
        else pending += piece;
      }
      setInterim(pending.trim());
      const said = finalText.trim();
      if (!said) return;
      restarts.current = 2;
      transcript.current(said);
    };
    next.onerror = event => {
      const code = typeof event?.error === "string" ? event.error : "unknown";
      if (engine.current === next) { release(speechErrorMessage(code)); return; }
      setHint(speechErrorMessage(code));
      try { next.abort(); } catch { /* already stopped */ }
    };
    next.onend = () => {
      if (engine.current !== next) return;
      if (stoppingRef.current || !listeningRef.current) { release(); return; }
      // Chrome ends continuous sessions on silence; restart a couple of times
      // before leaving the control idle instead of looping forever.
      if (restarts.current <= 0) { release("语音输入已暂停，请点击继续。"); return; }
      restarts.current -= 1;
      try { next.start(); } catch { release("语音输入已暂停，请点击继续。"); }
    };
    try { next.start(); } catch {
      setHint(speechErrorMessage("unknown"));
      return;
    }
    engine.current = next;
    listeningRef.current = true;
    stoppingRef.current = false;
    restarts.current = 2;
    setListening(true);
    setInterim("");
    setHint("");
  }, [release]);

  const toggle = () => { if (listeningRef.current) stopGracefully(); else start(); };

  const selectText = () => {
    if (listeningRef.current) stopGracefully();
    onTextInput();
  };

  return <div className={styles.voiceRow}>
    <fieldset className={styles.composerModes} aria-label="回答方式">
      <button type="button" className={styles.textMode} aria-pressed={!listening} disabled={disabled} onClick={selectText}>文字输入</button>
      {supported !== false && <button type="button" className={listening ? `${styles.voiceBtn} ${styles.voiceActive}` : styles.voiceBtn}
        aria-pressed={listening} aria-label={listening ? "停止语音输入" : "用语音输入回答"}
        disabled={disabled} onClick={toggle}>
        <span className={styles.voiceDot} aria-hidden="true" />
        {listening ? "停止语音输入" : "语音输入"}
      </button>}
    </fieldset>
    <span className={styles.voiceHint}>{supported === false ? "当前浏览器不支持语音输入，请直接输入回答。"
      : listening ? "正在听写，说完一句会自动填入回答。"
        : "语音识别可能由浏览器调用其语音服务；提交前仅暂存本机。"}</span>
    {!!interim && <span className={styles.voiceInterim} aria-live="polite">识别中：{interim}</span>}
    {!!hint && <span className={styles.voiceHint} role="status">{hint}</span>}
  </div>;
}
