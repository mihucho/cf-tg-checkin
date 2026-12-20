function HelpBlock({ title, rows }: { title: string; rows: Array<[string, string]> }) {
  return (
    <div className="help-block">
      <h3 className="help-title">{title}</h3>
      <dl className="help-list">
        {rows.map(([code, desc]) => (
          <div className="help-row" key={code}>
            <dt>
              <code>{code}</code>
            </dt>
            <dd>{desc}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/** 「指令写法」速查：语法、四栏示例与目标识别顺序 */
export function TriggerHelp() {
  return (
    <section className="settings-extra" id="trigger-help">
      <div className="settings-extra-head">
        <div className="settings-extra-title">
          <h3 className="settings-section-title">指令写法</h3>
          <p className="card-desc">
            在收藏夹（或设置里的「指令来源」）里发一条消息，就能创建和管理任务。
          </p>
        </div>
      </div>
      <div className="settings-extra-body">
        <div className="dsl-syntax">
          <code>[时间] [动作...] [#修饰符]</code>
        </div>
        <div className="help-grid">
          <HelpBlock
            title="时间"
            rows={[
              ["9.30 / 09:30 / 21:05", "每天固定时间"],
              ["9.30-10.30", "窗口内随机一次"],
              ["每30分 / 每2小时", "周期循环"],
            ]}
          />
          <HelpBlock
            title="动作"
            rows={[
              ["签到", "发送普通文本；带空格用引号"],
              ["btn:立即签到", "按按钮文本点击"],
              ["btn:0,1", "按行列点击（从 0 开始）"],
              ["num:1", "发送数字"],
              ["wait:5", "等待 5 秒"],
              ["rand:早安|晚上好", "随机发一条"],
            ]}
          />
          <HelpBlock
            title="修饰符"
            rows={[
              ["#kw:签到成功|已签到", "成功关键词，任一命中即算成功"],
              ["#jitter:120", "执行前随机延迟最多 120 秒"],
              ["@example_bot", "指定目标账号 / 群组"],
              ["#once", "只执行一次"],
            ]}
          />
          <HelpBlock
            title="命令"
            rows={[
              ["列表", "查看所有任务及编号"],
              ["立即 1", "立即执行任务 #1"],
              ["开启 1 / 关闭 1", "启用 / 停用任务"],
              ["删除 1", "删除任务"],
              ["帮助", "回复一份用法说明"],
            ]}
          />
        </div>
        <div className="help-foot">
          <h3 className="help-foot-title">目标识别顺序</h3>
          <ol className="ordered">
            <li>消息文本里的 @target / t.me 链接</li>
            <li>转发 / 分享来源的会话</li>
            <li>被回复那条消息的发送者（回复机器人消息即可）</li>
            <li>设置里的 defaultTarget</li>
          </ol>
        </div>
      </div>
    </section>
  );
}
