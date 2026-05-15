import { useMemo, useState } from 'react'
import './App.css'

const SDK_SCRIPT_URL = 'https://static.sumsub.com/idensic/static/sns-websdk-builder.js'

const defaultTxnInfo = {
  txnId: `tr-sdk-${Date.now()}`,
  applicantWalletAddress: '0x611Fb08528080848Dd3439242fdfg993d18ADd95dsd',
  counterpartyWalletAddress: '0x611Fb08528080848Dd3439242fdfg993d18ADd95dsd',
  amount: 10,
  currencyCode: 'ETH',
  cryptoChain: '',
  direction: 'out',
}

const quickTemplates = {
  ethOut: {
    label: 'ETH outbound',
    value: defaultTxnInfo,
  },
  usdtOut: {
    label: 'USDT outbound',
    value: {
      ...defaultTxnInfo,
      txnId: `tr-usdt-${Date.now()}`,
      amount: 125,
      currencyCode: 'USDT',
      cryptoChain: 'ETH',
      direction: 'out',
    },
  },
  inbound: {
    label: 'Inbound transfer',
    value: {
      txnId: `tr-in-${Date.now()}`,
      direction: 'in',
      beneficiaryTxnId: 'beneficiary-txn-id-001',
    },
  },
}

function prettyJson(value) {
  return JSON.stringify(value, null, 2)
}

function normalizeError(error) {
  if (!error) return 'Unknown error'
  if (typeof error === 'string') return error
  return error.message || prettyJson(error)
}

function buildBackendInitRequest(initPayload) {
  const txnInfo = initPayload.txnInfo || {}
  const direction = txnInfo.direction === 'in' ? 'in' : 'out'

  if (direction === 'in') {
    return {
      endpoint: '/api/tr/init/in',
      body: {
        userId: initPayload.userId,
        levelName: initPayload.levelName,
        ttlInSecs: initPayload.ttlInSecs,
        beneficiaryTxnId: txnInfo.beneficiaryTxnId,
      },
    }
  }

  return {
    endpoint: '/api/tr/init/out',
    body: {
      userId: initPayload.userId,
      levelName: initPayload.levelName,
      ttlInSecs: initPayload.ttlInSecs,
      txnId: txnInfo.txnId,
      applicantWalletAddress: txnInfo.applicantWalletAddress,
      counterpartyWalletAddress: txnInfo.counterpartyWalletAddress,
      amount: txnInfo.amount,
      currencyCode: txnInfo.currencyCode,
      cryptoChain: txnInfo.cryptoChain,
    },
  }
}

async function readJsonResponse(response) {
  const text = await response.text()
  if (!text) {
    throw new Error(`HTTP ${response.status}: empty response body`)
  }

  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`HTTP ${response.status}: response is not JSON: ${text.slice(0, 180)}`)
  }
}

function App() {
  const [backend, setBackend] = useState({
    status: 'idle',
    data: null,
    error: '',
  })
  const [form, setForm] = useState({
    userId: 'test_user_001',
    ttlInSecs: '1800',
    levelName: 'travel-rule-sdk',
    lang: 'zh',
  })
  const [txnInfoText, setTxnInfoText] = useState(prettyJson(defaultTxnInfo))
  const [apiResult, setApiResult] = useState(null)
  const [apiError, setApiError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [sdkStatus, setSdkStatus] = useState('idle')
  const [eventLog, setEventLog] = useState([])

  const parsedTxnInfo = useMemo(() => {
    try {
      return { data: JSON.parse(txnInfoText), error: '' }
    } catch (error) {
      return { data: null, error: error.message }
    }
  }, [txnInfoText])

  const initPayload = useMemo(
    () => ({
      userId: form.userId.trim(),
      txnInfo: parsedTxnInfo.data || {},
      ttlInSecs: String(form.ttlInSecs || '1800').trim(),
      ...(form.levelName.trim() ? { levelName: form.levelName.trim() } : {}),
    }),
    [form.levelName, form.ttlInSecs, form.userId, parsedTxnInfo.data],
  )

  const backendInitRequest = useMemo(
    () => buildBackendInitRequest(initPayload),
    [initPayload],
  )

  const sdkToken = apiResult?.data?.token || ''
  const sdkLink = apiResult?.data?.link || ''

  function updateForm(field, value) {
    setForm((current) => ({ ...current, [field]: value }))
  }

  function addEvent(type, payload) {
    setEventLog((current) => [
      {
        id: `${Date.now()}-${Math.random()}`,
        time: new Date().toLocaleTimeString(),
        type,
        payload,
      },
      ...current.slice(0, 19),
    ])
  }

  function applyTemplate(templateKey) {
    const template = quickTemplates[templateKey]
    if (!template) return
    setTxnInfoText(prettyJson(template.value))
  }

  async function checkBackend() {
    setBackend({ status: 'checking', data: null, error: '' })
    try {
      const response = await fetch('/health')
      const data = await readJsonResponse(response)
      setBackend({ status: response.ok ? 'ready' : 'error', data, error: '' })
    } catch (error) {
      setBackend({ status: 'error', data: null, error: normalizeError(error) })
    }
  }

  async function initTravelRuleSdk(event) {
    event.preventDefault()
    setApiError('')
    setApiResult(null)
    setSdkStatus('idle')

    if (!form.userId.trim()) {
      setApiError('userId 不能为空。')
      return
    }

    if (parsedTxnInfo.error) {
      setApiError(`txnInfo JSON 解析失败：${parsedTxnInfo.error}`)
      return
    }

    setIsSubmitting(true)
    try {
      const response = await fetch(backendInitRequest.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backendInitRequest.body),
      })
      const data = await readJsonResponse(response)
      setApiResult(data)
      addEvent('api.response', data)

      if (!response.ok || !data.success) {
        setApiError('Travel Rule SDK init 请求失败，请查看响应内容。')
      }
    } catch (error) {
      const message = normalizeError(error)
      setApiError(`请求后端失败：${message}`)
      addEvent('api.error', { message })
    } finally {
      setIsSubmitting(false)
    }
  }

  function loadSdkScript() {
    return new Promise((resolve, reject) => {
      if (window.snsWebSdk) {
        resolve()
        return
      }

      const existingScript = document.querySelector(`script[src="${SDK_SCRIPT_URL}"]`)
      if (existingScript) {
        existingScript.addEventListener('load', resolve, { once: true })
        existingScript.addEventListener(
          'error',
          () => reject(new Error('Sumsub WebSDK 脚本加载失败。')),
          { once: true },
        )
        return
      }

      const script = document.createElement('script')
      script.src = SDK_SCRIPT_URL
      script.async = true
      script.onload = resolve
      script.onerror = () => reject(new Error('Sumsub WebSDK 脚本加载失败。'))
      document.head.appendChild(script)
    })
  }

  async function launchEmbeddedSdk() {
    if (!sdkToken) {
      setApiError('当前 API 响应里没有 token，无法内嵌启动 SDK。')
      return
    }

    setApiError('')
    setSdkStatus('loading')

    try {
      await loadSdkScript()
      const container = document.querySelector('#sumsub-sdk-container')
      if (container) container.innerHTML = ''

      const sdk = window.snsWebSdk
        .init(sdkToken, () => Promise.resolve(sdkToken))
        .withConf({ lang: form.lang })
        .withOptions({ addViewportTag: false, adaptIframeHeight: true })
        .on('idCheck.onReady', (payload) => addEvent('sdk.ready', payload))
        .on('idCheck.onStepCompleted', (payload) => addEvent('sdk.stepCompleted', payload))
        .on('idCheck.onApplicantStatusChanged', (payload) => {
          setSdkStatus('active')
          addEvent('sdk.statusChanged', payload)
        })
        .on('idCheck.onError', (payload) => {
          setSdkStatus('error')
          addEvent('sdk.error', payload)
        })
        .build()

      sdk.launch('#sumsub-sdk-container')
      setSdkStatus('active')
      addEvent('sdk.launch', { lang: form.lang })
    } catch (error) {
      setSdkStatus('error')
      setApiError(normalizeError(error))
      addEvent('sdk.error', { message: normalizeError(error) })
    }
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">React app on port 5173</p>
          <h1>Sumsub Travel Rule API & SDK 测试台</h1>
        </div>
        <button className="ghost-button" type="button" onClick={checkBackend}>
          检测后端
        </button>
      </header>

      <section className="status-strip" aria-live="polite">
        <div>
          <span className={`status-dot ${backend.status === 'ready' ? 'ok' : ''}`} />
          <span>{backend.status === 'ready' ? '后端已连接' : '等待后端连接'}</span>
        </div>
        <div>页面端口：5173</div>
        <div>API 代理：/api -&gt; localhost:3000</div>
        <div>Sumsub Root：{backend.data?.config?.apiUrl || '未读取'}</div>
      </section>

      {backend.error && <div className="alert">后端检测失败：{backend.error}</div>}
      {apiError && <div className="alert">{apiError}</div>}

      <section className="workflow-grid">
        <form className="panel request-panel" onSubmit={initTravelRuleSdk}>
          <div className="panel-heading">
            <div>
              <p className="eyebrow">API test</p>
              <h2>POST {backendInitRequest.endpoint}</h2>
            </div>
            <button type="submit" disabled={isSubmitting}>
              {isSubmitting ? '提交中...' : '初始化 Travel Rule SDK'}
            </button>
          </div>

          <div className="field-grid">
            <label>
              <span>userId</span>
              <input
                value={form.userId}
                onChange={(event) => updateForm('userId', event.target.value)}
                placeholder="n7v2lu8civ2j2vkau"
              />
            </label>
            <label>
              <span>ttlInSecs</span>
              <input
                value={form.ttlInSecs}
                onChange={(event) => updateForm('ttlInSecs', event.target.value)}
                inputMode="numeric"
              />
            </label>
            <label>
              <span>levelName</span>
              <input
                value={form.levelName}
                onChange={(event) => updateForm('levelName', event.target.value)}
                placeholder="可选"
              />
            </label>
            <label>
              <span>SDK language</span>
              <select value={form.lang} onChange={(event) => updateForm('lang', event.target.value)}>
                <option value="zh">zh</option>
                <option value="en">en</option>
              </select>
            </label>
          </div>

          <div className="template-row" aria-label="quick transaction templates">
            {Object.entries(quickTemplates).map(([key, template]) => (
              <button className="ghost-button small-button" key={key} type="button" onClick={() => applyTemplate(key)}>
                {template.label}
              </button>
            ))}
          </div>

          <label className="json-editor">
            <span>txnInfo JSON</span>
            <textarea
              value={txnInfoText}
              onChange={(event) => setTxnInfoText(event.target.value)}
              spellCheck="false"
            />
          </label>
        </form>

        <aside className="panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">Request preview</p>
              <h2>发送给后端的请求体</h2>
            </div>
            <div className={`pill ${parsedTxnInfo.error ? 'danger' : 'success'}`}>
              {parsedTxnInfo.error ? 'invalid json' : 'valid json'}
            </div>
          </div>
          <pre className="code-block">{prettyJson(backendInitRequest.body)}</pre>
        </aside>
      </section>

      <section className="result-grid">
        <div className="panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">API response</p>
              <h2>返回 token 和 WebSDK link</h2>
            </div>
            <div className={`pill ${apiResult?.success ? 'success' : apiResult ? 'danger' : ''}`}>
              {apiResult ? (apiResult.success ? 'success' : 'failed') : 'pending'}
            </div>
          </div>
          <pre className="code-block response-block">
            {apiResult ? prettyJson(apiResult) : '提交 API 请求后，这里会显示 Sumsub 返回结果。'}
          </pre>
          <div className="action-row">
            <button type="button" disabled={!sdkToken} onClick={launchEmbeddedSdk}>
              内嵌启动 WebSDK
            </button>
            <a
              className={`link-button ${sdkLink ? '' : 'disabled'}`}
              href={sdkLink || '#'}
              target="_blank"
              rel="noreferrer"
            >
              打开返回 link
            </a>
          </div>
        </div>

        <div className="panel sdk-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">SDK test</p>
              <h2>内嵌 WebSDK 容器</h2>
            </div>
            <div className={`pill ${sdkStatus === 'active' ? 'success' : sdkStatus === 'error' ? 'danger' : ''}`}>
              {sdkStatus}
            </div>
          </div>
          <div id="sumsub-sdk-container" className="sdk-container">
            <span>等待 Travel Rule init token</span>
          </div>
        </div>
      </section>

      <section className="panel event-panel">
        <div className="panel-heading">
          <div>
            <p className="eyebrow">Debug events</p>
            <h2>API / SDK 事件日志</h2>
          </div>
          <button className="ghost-button small-button" type="button" onClick={() => setEventLog([])}>
            清空日志
          </button>
        </div>
        {eventLog.length === 0 ? (
          <div className="empty-log">暂无事件。提交 API 或启动 SDK 后会显示调试日志。</div>
        ) : (
          <div className="event-list">
            {eventLog.map((event) => (
              <article className="event-item" key={event.id}>
                <div>
                  <strong>{event.type}</strong>
                  <span>{event.time}</span>
                </div>
                <pre>{prettyJson(event.payload)}</pre>
              </article>
            ))}
          </div>
        )}
      </section>
    </main>
  )
}

export default App
