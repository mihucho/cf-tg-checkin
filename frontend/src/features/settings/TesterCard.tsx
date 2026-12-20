import { useRef, useState, type ReactNode } from "react";
import { copyText, toast } from "@/app/feedback";
import { describeSchedule, targetLabel, stepSummary } from "@/app/format";
import { Icon } from "@/app/icons";
import { getState, setState, useAppState } from "@/app/store";
import type { Task } from "@/app/types";
import { Banner } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { createTaskFromParsed, parseTriggerText } from "./actions";
import { PARSE_EXAMPLES } from "./constants";

function Kv({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="kv">
      <span className="kv-label">{label}</span>
      <span className="kv-value">{value}</span>
    </div>
  );
}

function ParseResult({ creating, onCreatingChange }: { creating: boolean; onCreatingChange: (value: boolean) => void }) {
  const result = useAppState((state) => state.parse);
  if (!result) {
    return <p className="muted small">解析结果会显示在这里：时间、动作、目标和修饰符。</p>;
  }
  if (result.ok === false) {
    return (
      <Banner kind="fail">
        {String(result.error || "解析失败")}
      </Banner>
    );
  }
  const task = (result.task || {}) as Task;
  const schedule = describeSchedule(task.schedule);
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const keywords = Array.isArray(task.successKeywords) ? task.successKeywords : [];
  const jitter = Number(task.schedule?.jitterSeconds) > 0;
  const jitterSeconds = task.schedule?.jitterSeconds;

  const handleCreate = async () => {
    onCreatingChange(true);
    try {
      await createTaskFromParsed(task);
    } finally {
      onCreatingChange(false);
    }
  };

  return (
    <div className="parse-card">
      {result.explanation ? <p className="parse-explain">{String(result.explanation)}</p> : null}
      <Kv label="时间" value={schedule} />
      <Kv label="目标" value={targetLabel(task.target)} />
      <Kv
        label="动作"
        value={
          steps.length ? (
            <span className="chips">
              {steps.map((step, index) => (
                <span className="chip" key={index}>
                  {stepSummary(step)}
                </span>
              ))}
            </span>
          ) : (
            <span className="muted">无动作</span>
          )
        }
      />
      <Kv
        label="修饰符"
        value={
          <span className="chips">
            {keywords.length ? <span className="chip">{`#kw ${keywords.join("|")}`}</span> : null}
            {jitter ? <span className="chip">{`#jitter ${jitterSeconds}s`}</span> : null}
            {task.schedule && task.schedule.kind === "once" ? <span className="chip">#once</span> : null}
            {!keywords.length && !jitter ? <span className="muted">无</span> : null}
          </span>
        }
      />
      <div className="parse-actions">
        <Button
          size="sm"
          variant="primary"
          type="button"
          loading={creating}
          onClick={() => void handleCreate()}
        >
          <Icon name="plus" size={15} />
          <span>用这条指令建任务</span>
        </Button>
        <Button
          size="sm"
          type="button"
          onClick={() => void copyText(getState().testText || "", "指令已复制")}
        >
          <Icon name="copy" size={15} />
          <span>复制指令</span>
        </Button>
      </div>
    </div>
  );
}

/** 「指令试算」：输入一条指令，预览解析结果，并可直接建任务 */
export function TesterCard() {
  const testText = useAppState((state) => state.testText);
  const [parsing, setParsing] = useState(false);
  const [creating, setCreating] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const runParse = async () => {
    const text = String(getState().testText || "").trim();
    if (!text) {
      toast("先输入一条指令", { kind: "error" });
      textareaRef.current?.focus();
      return;
    }
    setParsing(true);
    try {
      const res = await parseTriggerText(text);
      setState({ parse: res });
    } finally {
      setParsing(false);
    }
  };

  return (
    <section className="settings-extra" id="dsl-tester">
      <div className="settings-extra-head">
        <div className="settings-extra-title">
          <h3 className="settings-section-title">指令试算</h3>
          <p className="card-desc">输入一条指令，预览会解析成什么任务。</p>
        </div>
        <Button
          variant="primary"
          id="dsl-parse-btn"
          loading={parsing}
          onClick={() => void runParse()}
        >
          <Icon name="arrowRight" size={15} />
          <span>查一下</span>
        </Button>
      </div>
      <div className="tester">
        <div className="field">
          <Label htmlFor="dsl-test">指令内容</Label>
          <Textarea
            className="code-input"
            id="dsl-test"
            rows={2}
            placeholder="9.30 签到 btn:立即签到 #kw:签到成功"
            spellCheck={false}
            ref={textareaRef}
            value={testText}
            onChange={(event) => setState({ testText: event.target.value })}
          />
        </div>
        <div className="chips">
          {PARSE_EXAMPLES.map((text) => (
            <Button
              key={text}
              variant="bare"
              className="chip chip-button"
              type="button"
              onClick={() => {
                setState({ testText: text });
                void runParse();
              }}
            >
              <Icon name="terminal" size={12} />
              <span>{text}</span>
            </Button>
          ))}
        </div>
        <div className="parse-out" id="parse-out">
          <ParseResult creating={creating} onCreatingChange={setCreating} />
        </div>
      </div>
    </section>
  );
}
