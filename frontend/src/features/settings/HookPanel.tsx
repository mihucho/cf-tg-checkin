import { useEffect, useState } from "react";
import { api } from "@/app/api";
import { confirmDialog, copyText, toast } from "@/app/feedback";
import { formatFullTime, formatRelative, targetLabel, timezoneOffset } from "@/app/format";
import { Icon } from "@/app/icons";
import { useAppState } from "@/app/store";
import type { HookChannel, HookDelivery, Target } from "@/app/types";
import { Banner, EmptyState } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { AppDialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useServerTick } from "@/hooks/useServerTick";
import { SettingsField, SwitchField } from "./controls";
import {
  buildHookCurl,
  createHookChannel,
  deleteHookChannel,
  fetchHookChannels,
  fetchHookDetail,
  hookDeliveryAttemptLabel,
  hookUrl,
  resolveHookThreadId,
  rotateHookToken,
  testHookChannel,
  updateHookChannel,
  type HookCredentials,
} from "./hooks";

const DELIVERY_STATUS_LABEL: Record<string, string> = {
  pending: "等待发送",
  sent: "已发送",
  failed: "失败",
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function deliveryStatusLabel(status?: string): string {
  return DELIVERY_STATUS_LABEL[String(status || "")] || "等待发送";
}

function deliveryStatusClass(status?: string): string {
  if (status === "sent") return "is-ok";
  if (status === "failed") return "is-fail";
  return "is-idle";
}

interface HookFormState {
  name: string;
  query: string;
  resolved: Target | null;
  template: string;
  threadId: string;
  ratePerMinute: string;
  ratePerDay: string;
  hmacSecret: string;
  enabled: boolean;
}

function emptyForm(): HookFormState {
  return {
    name: "",
    query: "",
    resolved: null,
    template: "",
    threadId: "",
    ratePerMinute: "10",
    ratePerDay: "200",
    hmacSecret: "",
    enabled: true,
  };
}

/** 一次性展示入站地址、令牌与 curl 示例（关闭后不可再查看令牌） */
function CredentialsBlock({ channel, token }: { channel: HookChannel; token: string }) {
  const url = hookUrl(channel.id);
  const curl = buildHookCurl(url, token);
  return (
    <div className="stack-sm">
      <Banner kind="warn">
        <p>令牌只在创建或轮换时显示一次，关闭后无法再次查看，请立即保存。</p>
      </Banner>
      <SettingsField id={`hook-url-${channel.id}`} label="入站地址">
        <div className="input-row">
          <Input
            id={`hook-url-${channel.id}`}
            className="code-input"
            readOnly
            value={url}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button type="button" onClick={() => void copyText(url, "地址已复制")}>
            <Icon name="copy" size={15} />
            <span>复制地址</span>
          </Button>
        </div>
      </SettingsField>
      <SettingsField id={`hook-token-${channel.id}`} label="访问令牌">
        <div className="input-row">
          <Input
            id={`hook-token-${channel.id}`}
            className="code-input"
            readOnly
            value={token}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button type="button" onClick={() => void copyText(token, "令牌已复制")}>
            <Icon name="copy" size={15} />
            <span>复制令牌</span>
          </Button>
        </div>
      </SettingsField>
      <SettingsField id={`hook-curl-${channel.id}`} label="curl 示例">
        <Textarea
          id={`hook-curl-${channel.id}`}
          className="code-input"
          readOnly
          rows={5}
          value={curl}
          onFocus={(event) => event.currentTarget.select()}
        />
        <div className="form-actions">
          <Button type="button" size="sm" onClick={() => void copyText(curl, "示例已复制")}>
            <Icon name="copy" size={14} />
            <span>复制示例</span>
          </Button>
        </div>
      </SettingsField>
    </div>
  );
}

function DeliveryList({
  deliveries,
  timezone,
}: {
  deliveries: HookDelivery[];
  timezone: number;
}) {
  if (!deliveries.length) {
    return <p className="field-hint">还没有投递记录。外部系统调用入站地址后，结果会显示在这里。</p>;
  }
  return (
    <div className="stack-xs">
      {deliveries.map((item) => {
        const attemptLabel = hookDeliveryAttemptLabel(item);
        return (
          <div key={item.id} className="parse-card">
            <div className="chips">
              <span className={`status ${deliveryStatusClass(item.status)}`}>
                {deliveryStatusLabel(item.status)}
              </span>
              <span className="field-hint num">
                {`#${item.id} · ${formatFullTime(item.sentAt ?? item.createdAt, timezone)}`}
              </span>
              {attemptLabel ? <span className="field-hint">{attemptLabel}</span> : null}
            </div>
            {item.preview ? <p className="card-desc">{item.preview}</p> : null}
            {item.error ? <p className="field-hint is-error">{item.error}</p> : null}
          </div>
        );
      })}
    </div>
  );
}

/** 「入站 Webhook」分组：通道列表、新建、轮换、测试发送与最近投递 */
export function HookPanel() {
  const settings = useAppState((state) => state.data?.settings);
  const timezone = timezoneOffset(settings);
  const now = useServerTick(30_000);
  const [channels, setChannels] = useState<HookChannel[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState<HookFormState>(() => emptyForm());
  const [resolving, setResolving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createdInfo, setCreatedInfo] = useState<HookCredentials | null>(null);

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<{ channel: HookChannel; deliveries: HookDelivery[] } | null>(null);
  const [rotatedInfo, setRotatedInfo] = useState<HookCredentials | null>(null);
  const [testing, setTesting] = useState(false);

  const loadChannels = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const list = await fetchHookChannels();
      setChannels(list);
      setLoadError("");
    } catch (error) {
      setLoadError(errorMessage(error, "读取通道失败"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadChannels();
  }, []);

  const resetCreate = () => {
    setForm(emptyForm());
    setCreatedInfo(null);
  };

  const updateForm = (patch: Partial<HookFormState>) => {
    setForm((previous) => ({ ...previous, ...patch }));
  };

  const handleResolve = async () => {
    const raw = form.query.trim();
    const query = raw.replace(/#\d{1,12}$/, "").trim();
    if (!query) {
      toast("先填一个目标再解析", { kind: "error" });
      return;
    }
    setResolving(true);
    try {
      const res = await api<{ peer?: Target | null }>("/api/resolve", { method: "POST", body: { query } });
      if (!res?.peer) throw new Error("服务端没有返回目标信息");
      setForm((previous) => ({
        ...previous,
        resolved: res.peer || null,
        threadId: resolveHookThreadId(previous.threadId, raw),
      }));
      toast(`已解析：${targetLabel(res.peer)}`, { kind: "ok" });
    } catch (error) {
      setForm((previous) => ({ ...previous, resolved: null }));
      toast(errorMessage(error, "解析失败"), { kind: "error" });
    } finally {
      setResolving(false);
    }
  };

  const handleCreate = async () => {
    if (!form.resolved) {
      toast("先点解析确认目标", { kind: "error" });
      return;
    }
    const threadValue = Number.parseInt(form.threadId, 10);
    setCreating(true);
    try {
      const created = await createHookChannel({
        name: form.name.trim() || "未命名通道",
        target: form.resolved,
        threadId: Number.isFinite(threadValue) && threadValue > 0 ? threadValue : null,
        template: form.template,
        enabled: form.enabled,
        ratePerMinute: Number(form.ratePerMinute) || 10,
        ratePerDay: Number(form.ratePerDay) || 200,
        ...(form.hmacSecret.trim() ? { hmacSecret: form.hmacSecret.trim() } : {}),
      });
      setCreatedInfo(created);
      await loadChannels(true);
    } catch (error) {
      toast(errorMessage(error, "创建失败"), { kind: "error" });
    } finally {
      setCreating(false);
    }
  };

  const toggleChannel = async (channel: HookChannel, enabled: boolean) => {
    try {
      await updateHookChannel(channel.id, { enabled });
      toast(enabled ? `已启用「${channel.name || "通道"}」` : `已停用「${channel.name || "通道"}」`, { kind: "ok" });
      await loadChannels(true);
    } catch (error) {
      toast(errorMessage(error, "修改失败"), { kind: "error" });
    }
  };

  const openDetail = async (channelId: string) => {
    setDetailOpen(true);
    setDetail(null);
    setRotatedInfo(null);
    setDetailLoading(true);
    try {
      setDetail(await fetchHookDetail(channelId));
    } catch (error) {
      toast(errorMessage(error, "读取通道详情失败"), { kind: "error" });
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleRotate = async () => {
    if (!detail) return;
    const ok = await confirmDialog({
      title: "轮换访问令牌",
      message: "轮换后旧令牌立即失效，外部系统需要更新配置后才能继续投递。",
      confirmLabel: "轮换令牌",
      danger: true,
    });
    if (!ok) return;
    try {
      const rotated = await rotateHookToken(detail.channel.id);
      setRotatedInfo(rotated);
      setDetail(await fetchHookDetail(detail.channel.id));
      toast("令牌已轮换", { kind: "ok" });
      await loadChannels(true);
    } catch (error) {
      toast(errorMessage(error, "轮换失败"), { kind: "error" });
    }
  };

  const handleTest = async () => {
    if (!detail) return;
    setTesting(true);
    try {
      await testHookChannel(detail.channel.id);
      toast("测试消息已发送", { kind: "ok" });
      setDetail(await fetchHookDetail(detail.channel.id));
      await loadChannels(true);
    } catch (error) {
      toast(errorMessage(error, "测试发送失败"), { kind: "error" });
    } finally {
      setTesting(false);
    }
  };

  const handleDelete = async () => {
    if (!detail) return;
    const ok = await confirmDialog({
      title: "删除 Webhook 通道",
      message: "删除后通道配置与投递记录都会被移除，外部调用会立即失效。",
      confirmLabel: "删除通道",
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteHookChannel(detail.channel.id);
      setDetailOpen(false);
      setDetail(null);
      toast("通道已删除", { kind: "ok" });
      await loadChannels(true);
    } catch (error) {
      toast(errorMessage(error, "删除失败"), { kind: "error" });
    }
  };

  return (
    <section className="settings-extra" id="inbound-hooks">
      <div className="settings-extra-head">
        <div className="settings-extra-title">
          <h3 className="settings-section-title">入站 Webhook</h3>
          <p className="card-desc">
            外部系统通过通道地址投递消息，由当前 Telegram 账号发送到预设目标。每个通道绑定目标、模板与限额。
          </p>
        </div>
        <div className="card-actions">
          <Button type="button" onClick={() => void loadChannels()} loading={loading}>
            <Icon name="refresh" size={15} />
            <span>刷新</span>
          </Button>
          <Button
            type="button"
            variant="primary"
            onClick={() => {
              resetCreate();
              setCreateOpen(true);
            }}
          >
            <Icon name="plus" size={15} />
            <span>新建通道</span>
          </Button>
        </div>
      </div>

      <div className="settings-extra-body">
        <Banner kind="warn">
          <p>
            <strong>部署前提</strong>
          </p>
          <p>
            域名如果挂了 Cloudflare Access，外部系统会被拦在登录页，无法调用入站接口。推荐在 Access 里为
            /api/hook/* 路径添加 Bypass 策略：管理界面继续受 Access 保护，接口安全边界由通道令牌承担。
          </p>
          <p>
            备选：外部系统改用 *.workers.dev 地址调用，并把该主机名加入 ALLOWED_HOSTS。走 workers.dev
            时只放行精确匹配的 /api/hook/&lt;channelId&gt;，其余路径（包括管理界面与静态资源）一律 403，不要只把主机名加进白名单就以为安全。
          </p>
        </Banner>

        {loadError ? <Banner kind="fail">{loadError}</Banner> : null}

        {loading && !channels.length ? (
          <p className="field-hint">正在读取通道…</p>
        ) : !channels.length ? (
          <EmptyState
            inline
            iconName="send"
            title="还没有 Webhook 通道"
            text="点「新建通道」绑定一个目标，创建后会一次性显示入站地址与访问令牌。"
          />
        ) : (
          <div className="stack-sm">
            {channels.map((channel) => {
              const last = channel.lastDelivery;
              const lastText = last
                ? `${deliveryStatusLabel(last.status)} · ${formatRelative(last.sentAt ?? last.createdAt, now)}`
                : "暂无投递";
              return (
                <div key={channel.id} className="hook-row">
                  <div className="hook-row-main">
                    <div className="chips">
                      <strong>{channel.name || "未命名通道"}</strong>
                      <span className="tag">{channel.enabled ? "启用" : "停用"}</span>
                    </div>
                    <div className="hook-row-meta">
                      <span>{`目标：${targetLabel(channel.target)}`}</span>
                      <span>{`今日已受理：${channel.todayAccepted ?? 0} / ${channel.ratePerDay ?? 200}`}</span>
                      {channel.threadId ? <span>{`话题 #${channel.threadId}`}</span> : null}
                      <span>{`最近投递：${lastText}`}</span>
                    </div>
                  </div>
                  <div className="hook-row-actions">
                    <label className="switch">
                      <Switch
                        type="button"
                        checked={channel.enabled !== false}
                        onCheckedChange={(checked) => void toggleChannel(channel, checked === true)}
                      />
                      <span className="switch-text">{channel.enabled ? "启用" : "停用"}</span>
                    </label>
                    <Button type="button" size="sm" onClick={() => void openDetail(channel.id)}>
                      <Icon name="list" size={14} />
                      <span>详情</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <AppDialog
        open={createOpen}
        size="lg"
        title={createdInfo ? "通道已创建" : "新建 Webhook 通道"}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) resetCreate();
        }}
        footer={
          createdInfo ? (
            <div className="dialog-actions">
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  setCreateOpen(false);
                  resetCreate();
                }}
              >
                <Icon name="check" size={15} />
                <span>我已保存，关闭</span>
              </Button>
            </div>
          ) : (
            <div className="dialog-actions">
              <Button type="button" onClick={() => setCreateOpen(false)}>
                <Icon name="x" size={15} />
                <span>取消</span>
              </Button>
              <Button type="button" variant="primary" loading={creating} onClick={() => void handleCreate()}>
                <Icon name="plus" size={15} />
                <span>创建通道</span>
              </Button>
            </div>
          )
        }
      >
        {createdInfo ? (
          <CredentialsBlock channel={createdInfo.channel} token={createdInfo.token} />
        ) : (
          <div className="stack-sm">
            <SettingsField id="hook-create-name" label="通道名称" hint="只用于管理界面展示与投递记录。">
              <Input
                id="hook-create-name"
                value={form.name}
                placeholder="例如：CI 报警"
                autoComplete="off"
                onChange={(event) => updateForm({ name: event.target.value })}
              />
            </SettingsField>
            <SettingsField
              id="hook-create-target"
              label="目标会话"
              hint={
                form.resolved
                  ? `已解析：${targetLabel(form.resolved)}`
                  : "先填写目标并点解析确认，投递时只会发到这个目标。"
              }
            >
              <div className="input-row">
                <Input
                  id="hook-create-target"
                  value={form.query}
                  placeholder="@username 或 数字 ID"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => updateForm({ query: event.target.value, resolved: null })}
                />
                <Button type="button" loading={resolving} onClick={() => void handleResolve()}>
                  <Icon name="target" size={15} />
                  <span>解析</span>
                </Button>
              </div>
            </SettingsField>
            <SettingsField id="hook-create-thread" label="话题 ID（可选）">
              <Input
                id="hook-create-thread"
                type="number"
                min="1"
                value={form.threadId}
                placeholder="群组话题 id，不填表示发到会话本身"
                onChange={(event) => updateForm({ threadId: event.target.value })}
              />
            </SettingsField>
            <SettingsField
              id="hook-create-template"
              label="消息模板（可选）"
              hint={`支持 {{title}}、{{body}}、{{url}} 三个占位符；留空表示直接发送正文。`}
            >
              <Textarea
                id="hook-create-template"
                rows={4}
                value={form.template}
                placeholder={"🚨 {{title}}\n{{body}}"}
                onChange={(event) => updateForm({ template: event.target.value })}
              />
            </SettingsField>
            <div className="form-row">
              <SettingsField id="hook-create-rate-minute" label="每分钟限额">
                <Input
                  id="hook-create-rate-minute"
                  type="number"
                  min="1"
                  max="60"
                  value={form.ratePerMinute}
                  onChange={(event) => updateForm({ ratePerMinute: event.target.value })}
                />
              </SettingsField>
              <SettingsField id="hook-create-rate-day" label="每天限额">
                <Input
                  id="hook-create-rate-day"
                  type="number"
                  min="1"
                  max="1000"
                  value={form.ratePerDay}
                  onChange={(event) => updateForm({ ratePerDay: event.target.value })}
                />
              </SettingsField>
            </div>
            <SettingsField
              id="hook-create-hmac"
              label="签名密钥（可选）"
              hint="只存在服务端，不会回传；填写后要求请求带 X-Hook-Timestamp、Idempotency-Key 与 X-Hook-Signature 签名。"
            >
              <Input
                id="hook-create-hmac"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={form.hmacSecret}
                placeholder="填写后要求请求带 X-Hook-Signature 签名"
                onChange={(event) => updateForm({ hmacSecret: event.target.value })}
              />
            </SettingsField>
            <SwitchField
              label="通道状态"
              name="hook-create-enabled"
              checked={form.enabled}
              text={form.enabled ? "启用" : "停用"}
              hint="停用后外部投递会返回 403。"
              onChange={(enabled) => updateForm({ enabled })}
            />
          </div>
        )}
      </AppDialog>

      <AppDialog
        open={detailOpen}
        size="lg"
        title={detail?.channel.name || "通道详情"}
        onOpenChange={(open) => {
          setDetailOpen(open);
          if (!open) {
            setDetail(null);
            setRotatedInfo(null);
          }
        }}
        footer={
          <div className="dialog-actions">
            <Button type="button" onClick={() => setDetailOpen(false)}>
              <Icon name="x" size={15} />
              <span>关闭</span>
            </Button>
          </div>
        }
      >
        {detailLoading || !detail ? (
          <p className="field-hint">正在读取通道详情…</p>
        ) : (
          <div className="stack-sm">
            {rotatedInfo ? <CredentialsBlock channel={rotatedInfo.channel} token={rotatedInfo.token} /> : null}
            <div className="stack-xs">
              <div className="kv">
                <span className="kv-label">目标</span>
                <span className="kv-value">{targetLabel(detail.channel.target)}</span>
              </div>
              <div className="kv">
                <span className="kv-label">状态</span>
                <span className="kv-value">{detail.channel.enabled ? "启用" : "停用"}</span>
              </div>
              <div className="kv">
                <span className="kv-label">限额</span>
                <span className="kv-value">{`每分钟 ${detail.channel.ratePerMinute ?? 10} 次，每天 ${detail.channel.ratePerDay ?? 200} 次`}</span>
              </div>
              <div className="kv">
                <span className="kv-label">今日已受理</span>
                <span className="kv-value">{`${detail.channel.todayAccepted ?? 0} / ${detail.channel.ratePerDay ?? 200}`}</span>
              </div>
              <div className="kv">
                <span className="kv-label">签名校验</span>
                <span className="kv-value">{detail.channel.hmacSecretConfigured ? "已配置" : "未配置"}</span>
              </div>
            </div>
            <SettingsField id={`hook-detail-url-${detail.channel.id}`} label="入站地址">
              <div className="input-row">
                <Input
                  id={`hook-detail-url-${detail.channel.id}`}
                  className="code-input"
                  readOnly
                  value={hookUrl(detail.channel.id)}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  type="button"
                  onClick={() => void copyText(hookUrl(detail.channel.id), "地址已复制")}
                >
                  <Icon name="copy" size={15} />
                  <span>复制地址</span>
                </Button>
              </div>
            </SettingsField>
            {detail.channel.template ? (
              <SettingsField
                id={`hook-detail-template-${detail.channel.id}`}
                label="消息模板"
              >
                <Textarea
                  id={`hook-detail-template-${detail.channel.id}`}
                  className="code-input"
                  readOnly
                  rows={3}
                  value={detail.channel.template}
                />
              </SettingsField>
            ) : null}
            <div className="form-actions">
              <Button type="button" loading={testing} onClick={() => void handleTest()}>
                <Icon name="send" size={15} />
                <span>测试发送</span>
              </Button>
              <Button type="button" onClick={() => void handleRotate()}>
                <Icon name="refresh" size={15} />
                <span>轮换令牌</span>
              </Button>
              <Button type="button" variant="danger" onClick={() => void handleDelete()}>
                <Icon name="trash" size={15} />
                <span>删除通道</span>
              </Button>
            </div>
            <div className="settings-section-title">最近投递</div>
            <DeliveryList deliveries={detail.deliveries} timezone={timezone} />
          </div>
        )}
      </AppDialog>
    </section>
  );
}
