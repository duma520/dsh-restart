/**
 * dsh-restart — 客户端半身（中文界面）。
 *
 * 零构建：手写 ModuleLoader bundle，不依赖打包器。这是本机 DSH 插件的既有做法，
 * 好处是改完刷新页面就能看到，不用先跑一遍 tsdown 再重启 —— 对一个「专门用来
 * 重启」的插件来说，能少一次重启就少一次。
 *
 * 界面约定（遵循本机偏好）：
 *  - 控件外观交给系统，不自定义配色、不做蓝底主按钮；
 *  - 字体不指定，跟随系统；
 *  - 布局全用弹性尺寸，高低 DPI 与窄窗口下不溢出。
 *
 * 进度条是有依据的，不是装饰：重启分三段（投递 → 停机等待 → 拉起后预热），
 * 每段的时长就是配置里的 delaySeconds 与 warmupSeconds，进度按真实时间推进；
 * 同时轮询证据文件，一旦它被写就说明 worker 真的跑起来了。
 */

window.__ModuleLoader__.load({
  id: '@duma520/dsh-restart',
  factory: require => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** 与宿主 API 前缀一致。 */
    const API_BASE = '/@duma520/dsh-restart/api'

    /** 设置分区与插件详情页共用的标识。 */
    const SECTION_ID = 'dsh-restart'

    /**
     * 请求封装。
     * 重启期间服务端会整进程消失，fetch 必然失败；这不是错误，因此调用方
     * 需要能区分「真失败」与「进程没了」，这里把网络错误统一标记 offline。
     */
    const call = async (path, init) => {
      try {
        const response = await fetch(API_BASE + path, {
          headers: { accept: 'application/json', ...(init && init.body ? { 'content-type': 'application/json' } : {}) },
          ...init,
        })
        const text = await response.text()
        if (text.trim() === '') return { ok: false, offline: response.status === 0, error: `空响应（HTTP ${response.status}）` }
        try {
          return JSON.parse(text)
        } catch {
          return { ok: false, error: `响应不是 JSON：${text.slice(0, 200)}` }
        }
      } catch (error) {
        return { ok: false, offline: true, error: String(error && error.message ? error.message : error) }
      }
    }

    /** 阶段化进度：0 → 投递；1 → 停机等待；2 → 拉起预热；3 → 采样证据。 */
    const PHASES = ['已投递，等待进程退出', '进程退出中', '等待新进程启动并预热', '采集证据']

    /**
     * 进度推进器。
     *
     * 为什么不用「假进度条每 100ms 涨一点」：那样涨到 90% 后会无限等，用户无法
     * 判断是卡住还是正常。这里按配置的真实秒数走：delay 段结束进入预热段，
     * 预热段结束停在 95% 并提示「证据应在几秒内出现」，把不确定性显式说出来。
     */
    const useRestartProgress = (delaySeconds, warmupSeconds) => {
      const [state, setState] = useState({ running: false, phase: 0, percent: 0, startedAt: 0, message: '' })
      const timer = useRef(null)

      const stop = useCallback(() => {
        if (timer.current !== null) {
          clearInterval(timer.current)
          timer.current = null
        }
      }, [])

      const begin = useCallback(() => {
        stop()
        const startedAt = Date.now()
        const delayMs = Math.max(1, Number(delaySeconds) || 10) * 1000
        const warmupMs = Math.max(1, Number(warmupSeconds) || 120) * 1000
        const totalMs = delayMs + warmupMs
        setState({ running: true, phase: 0, percent: 2, startedAt, message: PHASES[0] })
        timer.current = setInterval(() => {
          const elapsed = Date.now() - startedAt
          const percent = Math.min(95, Math.round((elapsed / totalMs) * 95))
          const phase = elapsed < delayMs ? 0 : elapsed < totalMs ? 2 : 3
          setState({
            running: true,
            phase,
            percent,
            startedAt,
            message: PHASES[phase] + (phase === 3 ? '：证据文件应已写出，页面如果断开说明进程真的重启了' : ''),
          })
        }, 250)
      }, [delaySeconds, warmupSeconds, stop])

      const finish = useCallback(message => {
        stop()
        setState(prev => ({ ...prev, running: false, percent: 100, message }))
      }, [stop])

      useEffect(() => () => stop(), [stop])

      return { state, begin, finish }
    }

    /** 一行「标签 + 值」，用于状态展示。 */
    const row = (label, value) => h(
      'div',
      { style: { display: 'flex', gap: '8px', alignItems: 'baseline', fontSize: '12px', lineHeight: '1.7' } },
      h('span', { style: { opacity: 0.65, flex: '0 0 auto', minWidth: '84px' } }, label),
      h('span', { style: { wordBreak: 'break-all' } }, String(value === undefined || value === null || value === '' ? '（未设置）' : value)),
    )

    /** 一个带说明的表单字段。 */
    const field = (label, hint, input) => h(
      'label',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '10px' } },
      h('span', { style: { fontSize: '12px', fontWeight: 600 } }, label),
      input,
      hint ? h('span', { style: { fontSize: '11px', opacity: 0.6, lineHeight: '1.5' } }, hint) : null,
    )

    const textInput = (value, onChange, placeholder) => h('input', {
      type: 'text',
      value: value === undefined || value === null ? '' : value,
      placeholder: placeholder || '',
      onChange: event => onChange(event.target.value),
      style: { width: '100%', boxSizing: 'border-box', padding: '4px 6px', font: 'inherit' },
    })

    const numberInput = (value, onChange, min, max) => h('input', {
      type: 'number',
      value: Number.isFinite(Number(value)) ? Number(value) : '',
      min,
      max,
      onChange: event => onChange(Number(event.target.value)),
      style: { width: '112px', padding: '4px 6px', font: 'inherit' },
    })

    /** 下拉选择。选项值直接就是落盘字段值，避免多一层映射。 */
    const selectInput = (value, options, onChange) => h('select', {
      value,
      onChange: event => onChange(event.target.value),
      style: { padding: '4px 6px', font: 'inherit', minWidth: '180px' },
    }, options.map(option => h('option', { key: option.value, value: option.value }, option.label)))

    /** 进度条。用原生 progress 元素，外观交给系统。 */
    const progressBar = (percent, label) => h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px', margin: '10px 0' } },
      h('progress', { value: Math.max(0, Math.min(100, percent)), max: 100, style: { width: '100%', height: '10px' } }),
      h('span', { style: { fontSize: '11px', opacity: 0.75 } }, `${label}（${Math.round(percent)}%）`),
    )

    /**
     * 当前界面正在看哪个会话。
     *
     * 用来告诉宿主「发起这次重启的会话是哪个」：如果两个会话都在忙、其中一个是
     * 我自己，「等所有会话结束」就会变成等我这一轮结束，而我这一轮正等着这次
     * 调用的返回 —— 死锁。带上它宿主才能把自己排除掉。
     *
     * 取法与 run2skill 的设置页一致（src/client/run2skill-settings-page.ts:1711）：
     * 只认 mainView 保留的唯一一个会话。
     */
    const currentSessionId = (ctx) => {
      try {
        const snapshot = ctx?.sessions?.list?.getSnapshot?.()
        if (snapshot === undefined || snapshot === null) return undefined
        const visible = Object.values(snapshot.byId || {}).filter(item => (item.retainedBy?.mainView ?? 0) > 0)
        return visible.length === 1 ? visible[0].id : undefined
      } catch {
        return undefined
      }
    }

    /** 主面板。compact=true 时用于插件详情页，隐藏配置说明只留操作。 */
    const RestartPanel = ({ compact, ctx }) => {
      const [info, setInfo] = useState(null)
      const [draft, setDraft] = useState(null)
      const [note, setNote] = useState('')
      const [reportText, setReportText] = useState('')
      const progress = useRestartProgress(
        draft ? draft.delaySeconds : 10,
        draft ? draft.warmupSeconds : 120,
      )

      const refresh = useCallback(async () => {
        const result = await call('/info', { method: 'GET' })
        if (!result.ok) {
          setNote(result.offline ? '连不上宿主（DSH 可能正在重启）' : result.error || '读取状态失败')
          return
        }
        setInfo(result)
        setDraft(prev => prev ?? result.config)
        if (result.report && typeof result.report.text === 'string') setReportText(result.report.text)
      }, [])

      useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 5000)
        return () => clearInterval(timer)
      }, [refresh])

      /**
       * 逐字段实时保存：改完立刻 POST /config，不设「保存」按钮。
       * 规则要求所有设置实时落盘，重启后不丢。
       */
      const patch = useCallback(async patchValue => {
        setDraft(prev => ({ ...(prev || {}), ...patchValue }))
        const result = await call('/config', { method: 'POST', body: JSON.stringify(patchValue) })
        if (!result.ok) setNote(result.offline ? '保存失败：连不上宿主' : `保存失败：${result.error || '未知原因'}`)
        else setNote('已保存')
      }, [])

      const startRestart = useCallback(async () => {
        setNote('正在投递重启…')
        progress.begin()
        const callerSessionId = currentSessionId(ctx)
        const result = await call('/start', {
          method: 'POST',
          body: JSON.stringify(callerSessionId === undefined ? {} : { callerSessionId }),
        })
        if (result.ok) {
          const busyNote = Array.isArray(result.interrupted) && result.interrupted.length > 0
            ? `已打断 ${result.interrupted.length} 个会话，重启后会叫醒它们。`
            : result.waitedMs > 0
              ? `等了 ${Math.round(result.waitedMs / 1000)} 秒直到所有会话跑完。`
              : ''
          progress.finish(`已交给 worker（pid ${result.workerPid}）。DSH 会在约 ${draft ? draft.delaySeconds : 10} 秒内退出并被重新拉起；页面断开是正常现象。${busyNote}`)
        } else {
          progress.finish(`没有发起重启：${result.error || '未知原因'}`)
        }
        setNote(result.ok ? `worker pid ${result.workerPid}` : `失败：${result.error || '未知原因'}`)
      }, [draft, progress, ctx])

      const checks = info && info.checks ? info.checks : {}
      const checkLine = useMemo(() => {
        const items = []
        items.push(checks.launcherExists ? '启动器就绪' : '启动器缺失')
        if (checks.buildArtifactExists !== undefined) items.push(checks.buildArtifactExists ? '构建产物存在' : '构建产物不存在')
        if (checks.exePathExists !== undefined) items.push(checks.exePathExists ? '可执行文件存在' : '可执行文件不存在')
        if (checks.logPathExists !== undefined) items.push(checks.logPathExists ? '日志存在' : '日志不存在')
        return items.join(' · ')
      }, [checks])

      if (draft === null) {
        return h('div', { style: { padding: '12px', fontSize: '12px', opacity: 0.7 } }, '正在读取插件状态…')
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '4px 2px' } },
        h('p', { style: { margin: '0 0 6px', fontSize: '12px', opacity: 0.7, lineHeight: '1.6' } },
          '改完插件源码、构建完成后，用这里让改动真正生效。重启由脱离进程树的 worker 执行，所以 DSH 退出后仍会被重新拉起。'),

        progressBar(progress.state.percent, progress.state.message || '尚未开始'),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '8px' } },
          h('button', { type: 'button', onClick: startRestart, disabled: progress.state.running },
            progress.state.running ? '重启进行中…' : '立即重启 DSH'),
          h('button', {
            type: 'button',
            onClick: async () => {
              await refresh()
              setNote('已刷新')
            },
          }, '刷新状态'),
          note ? h('span', { style: { fontSize: '11px', opacity: 0.7 } }, note) : null,
        ),

        h('div', { style: { fontSize: '11px', opacity: 0.7, marginBottom: '8px' } }, checkLine),

        h('details', { open: !compact },
          h('summary', { style: { cursor: 'pointer', fontSize: '12px', fontWeight: 600, marginBottom: '8px' } }, '重启设置（改动即时保存）'),
          field('进程名', '任务管理器里显示的名字，默认 DeepSeek Harness。',
            textInput(draft.processName, value => patch({ processName: value }), 'DeepSeek Harness')),
          field('可执行文件路径', '留空则自动从运行中的进程或 PATH 里找，一般不用填。',
            textInput(draft.exePath, value => patch({ exePath: value }), '例如 D:\\App\\App.exe')),
          field('构建产物路径', '填了才会核对「新进程是否晚于构建」。这是重启唯一有意义的证据，建议填。',
            textInput(draft.buildArtifact, value => patch({ buildArtifact: value }), '例如 G:\\DSH\\dsh-plugins\\xxx\\lib\\index.js')),
          field('日志路径', '填了会统计重启后新增了多少条异常事件（构建前代码是否真的换掉了）。',
            textInput(draft.logPath, value => patch({ logPath: value }), '例如 %USERPROFILE%\\.dsh\\xxx\\logs\\xxx.log')),
          field('证据文件路径', '重启过程与结果都追加写到这里，重启后回来看它。',
            textInput(draft.reportPath, value => patch({ reportPath: value }), '默认 ~/.dsh/dsh-restart/last-restart.txt')),
          field('重启后验证命令', '可选。进程拉起来之后自动执行，用来确认业务真的恢复了。',
            textInput(draft.verifyCommand, value => patch({ verifyCommand: value }), '例如 node probes\\verify-live.mjs')),
          h('div', { style: { display: 'flex', gap: '20px', flexWrap: 'wrap' } },
            field('退出前等待（秒）', '留出时间让这次点击的响应先回到浏览器，太小会看不到结果。',
              numberInput(draft.delaySeconds, value => patch({ delaySeconds: value }), 1, 120)),
            field('启动后预热（秒）', 'DSH 冷启动实测约 6 分钟。太短会把「还在启动」误判成「没起来」。',
              numberInput(draft.warmupSeconds, value => patch({ warmupSeconds: value }), 10, 1800)),
          ),

          h('div', { style: { borderTop: '1px solid rgba(127,127,127,0.25)', margin: '10px 0 12px' } }),
          h('p', { style: { margin: '0 0 8px', fontSize: '12px', fontWeight: 600 } }, '有会话正在干活时'),
          h('p', { style: { margin: '0 0 10px', fontSize: '11px', opacity: 0.65, lineHeight: 1.6 } },
            '重启会把所有会话一起打断。正在跑回合的会话会被截成半截，你看到的是「本轮已中止」。这里决定要不要等它们。'),
          field('其它会话还在跑时',
            draft.onBusy === 'restart'
              ? '立刻重启，被强行打断的会话会在新进程起来后自动叫醒接着干。'
              : '等它们跑完再重启。等太久也不会一直拖住：到下面的上限就照样重启，并把没跑完的会话记下来重启后叫醒。',
            selectInput(draft.onBusy, [
              { value: 'wait', label: '等所有会话结束再重启' },
              { value: 'restart', label: '不等，直接重启（打断它们）' },
            ], value => patch({ onBusy: value }))),
          draft.onBusy === 'wait'
            ? field('最多等多久（秒）', '到点仍未跑完就照样重启。用户点了重启，无限期拖住比打断更糟。',
              numberInput(draft.waitTimeoutSeconds, value => patch({ waitTimeoutSeconds: value }), 0, 3600))
            : null,
          field('重启后叫醒被打断的会话', '把被打断的会话记下来，新进程起来后逐个投递一次「接着干」，再删除那条临时任务。关掉就只重启不恢复。',
            h('input', {
              type: 'checkbox',
              checked: draft.resumeInterrupted !== false,
              onChange: event => patch({ resumeInterrupted: event.target.checked }),
              style: { width: 'auto', margin: 0 },
            })),
          draft.resumeInterrupted !== false
            ? field('叫醒前等多久（秒）', '新进程刚起来时窗口会话可能还没就绪，太早投递会撞上「目标会话不存在」。',
              numberInput(draft.resumeInterruptedAfterSeconds, value => patch({ resumeInterruptedAfterSeconds: value }), 0, 600))
            : null,
          draft.resumeInterrupted !== false
            ? field('叫醒时说的话', '留空用内置文案，写明「接着上次没做完的继续，不要重新开始」。',
              textInput(draft.resumeInterruptedPrompt, value => patch({ resumeInterruptedPrompt: value }),
                '留空 = 本会话刚才因为 DSH 重启被中断了，请接着上一次没做完的工作继续，不要重新开始。'))
            : null,

          h('div', { style: { borderTop: '1px solid rgba(127,127,127,0.25)', margin: '10px 0 12px' } }),
          h('p', { style: { margin: '0 0 8px', fontSize: '12px', fontWeight: 600 } }, '重启后补投定时任务'),
          field('定时任务 id', '重启落在两次定时触发之间时，没人接着干活。填了会在新进程起来后补投一次。留空不启用。',
            textInput(draft.resumeScheduleId, value => patch({ resumeScheduleId: value }), '例如 schedule-xxxxxxxx-xxxx-xxxx')),
          field('补投前等多久（秒）', '新进程里等几秒再投递。太早会话持久化可能还没就绪。',
            numberInput(draft.resumeAfterSeconds, value => patch({ resumeAfterSeconds: value }), 0, 600)),
        ),

        reportText
          ? h('details', { style: { marginTop: '8px' } },
            h('summary', { style: { cursor: 'pointer', fontSize: '12px', fontWeight: 600 } }, '上一次的重启证据'),
            h('pre', {
              style: {
                margin: '8px 0 0',
                padding: '8px',
                maxHeight: '240px',
                overflow: 'auto',
                fontSize: '11px',
                lineHeight: '1.5',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
                border: '1px solid rgba(127,127,127,0.35)',
              },
            }, reportText))
          : null,
      )
    }

    function apply(ctx) {
      // 设置分区：用户日常入口。
      ctx.effect(() => ctx.slots.inject('settings.section', () => {
        return ctx.slots.register({ name: 'settings.section', id: SECTION_ID, order: 41, label: () => '重启 DSH' },
          () => h(RestartPanel, { compact: false, ctx }))
      }), 'dsh-restart: 设置分区')

      // 插件详情页里的配置区：装了插件就能在插件列表里找到它。
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => {
        return ctx.slots.register({ name: 'plugins.bundle.config', key: '@duma520/dsh-restart' },
          () => h(RestartPanel, { compact: true, ctx }))
      }), 'dsh-restart: 插件详情页配置区')
    }

    module.exports.apply = apply
    module.exports.inject = ['slots']
    module.exports.name = '@duma520/dsh-restart'
    return module.exports
  },
})
