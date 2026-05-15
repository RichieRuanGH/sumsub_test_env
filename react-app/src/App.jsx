import { useMemo, useState } from 'react'
import './App.css'

const initialTxnInfo = {
  txnId: `tr-test-${Date.now()}`,
  applicantWalletAddress: '0x611Fb08528080848Dd3439242fdfg993d18ADd95dsd',
  counterpartyWalletAddress: '0x611Fb08528080848Dd3439242fdfg993d18ADd95dsd',
  amount: 10,
  currencyCode: 'ETH',
  cryptoChain: '',
  direction: 'out',
}

function formatJson(value) {
  return JSON.stringify(value, null, 2)
}

function App() {
  const [health, setHealth] = useState(null)
  const [form, setForm] = useState({
    userId: 'test_user_001',
    ttlInSecs: '1800',
    levelName: 'travel-rule-sdk',
  })
  const [txnInfoText, setTxnInfoText] = useState(formatJson(initialTxnInfo))
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [sdkState, setSdkState] = useState('idle')

  const parsedTxnInfo = useMemo(() => {
    try {
      return { value: JSON.parse(txnInfoText), error: '' }
    } catch (err) {
      return { value: null, error: err.message }
    }
  }, [txnInfoText])

  const generatedRequest = {
    userId: form.userId,
    txnInfo: parsedTxnInfo.value || {},
    ttlInSecs: form.ttlInSecs,
    ...(form.levelName ? { levelName: form.levelName } : {}),
  }

  function updateForm(field, value) {
    setForm((current) => ({ ...current, [field]: value }))
  }

  async function checkHealth() {
    setError('')
    try {
      const response = await fetch('/health')
      const data = await response.json()
      setHealth(data)
    } catch (err) {
      setHealth(null)
      setError(`服务状态检测失败：${err.message}`)
    }
  }

  async function submitInit(event) {
    event.preventDefault()
    setError('')
    setResult(null)
    setSdkState('idle')

    if (!form.userId.trim()) {
      setError('请输入 userId')
      return
    }

    if (parsedTxnInfo.error) {
      setError(`txnInfo JSON 无法解析：${parsedTxnInfo.error}`)
      return
    }

    setIsLoading(true)
    try {
      const response = await fetch('/api/sumsub/tr/sdk/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(generatedRequest),
      })
      const data = await response.json()
      setResult(data)
      if (!response.ok || !data.success) {
        setError('Travel Rule SDK init 请求失败，请查看响应详情。')
      }
    } catch (err) {
      setError(`请求失败：${err.message}`)
    } finally {
      setIsLoading(false)
    }
  }

  function loadSdkScript() {
    return new Promise((resolve, reject) => {
      if (window.snsWebSdk) {
        resolve()
        return
      }

      const script = document.createElement('script')
      script.src = 'https://static.sumsub.com/idensic/static/sns-websdk-builder.js'
      script.async = true
      script.onload = resolve
      script.onerror = () => reject(new Error('Sumsub WebSDK 脚本加载失败'))
      document.head.appendChild(script)
    })
  }

  async function launchWebSdk() {
    const token = result?.data?.token
    if (!token) {
      setError('当前响应中没有 token，无法启动内嵌 WebSDK。')
      return
    }

    setError('')
    setSdkState('loading')

    try {
      await loadSdkScript()
      const container = document.querySelector('#sumsub-sdk-container')
      container.innerHTML = ''

      const sdk = window.snsWebSdk
        .init(token, () => Promise.resolve(result?.data?.token))
        .withConf({ lang: 'zh' })
        .withOptions({ addViewportTag: false, adaptIframeHeight: true })
        .on('idCheck.onError', (payload) => {
          setSdkState('error')
          setError(`WebSDK 事件错误：${JSON.stringify(payload)}`)
        })
        .on('idCheck.onApplicantStatusChanged', () => setSdkState('active'))
        .build()

      sdk.launch('#sumsub-sdk-container')
      setSdkState('active')
    } catch (err) {
      setSdkState('error')
      setError(err.message)
    }
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Sumsub Travel Rule</p>
          <h1>SDK init 测试页面</h1>
        </div>
        <button className="ghost-button" type="button" onClick={checkHealth}>
          检测服务
        </button>
      </header>

      <section className="status-strip" aria-live="polite">
        <div>
          <span className={`status-dot ${health?.status === 'ok' ? 'ok' : ''}`} />
          <span>{health?.status === 'ok' ? '后端服务已连接' : '等待检测后端服务'}</span>
        </div>
        <div>Root URL: {health?.config?.apiUrl || 'SUMSUB_API_URL 未读取'}</div>
        <div>Token: {health?.config?.tokenConfigured ? '已配置' : '未确认'}</div>
        <div>Secret: {health?.config?.secretConfigured ? '已配置' : '未确认'}</div>
      </section>

      {error && <div className="alert">{error}</div>}

      <div className="workspace-grid">
        <form className="panel request-panel" onSubmit={submitInit}>
          <div className="panel-heading">
            <div>
              <p className="eyebrow">POST</p>
              <h2>/resources/tr/sdk/init</h2>
            </div>
            <button type="submit" disabled={isLoading}>
              {isLoading ? '提交中...' : '初始化 SDK'}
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
            <label className="wide-field">
              <span>levelName</span>
              <input
                value={form.levelName}
                onChange={(event) => updateForm('levelName', event.target.value)}
                placeholder="可选"
              />
            </label>
          </div>

          <label className="json-editor">
            <span>txnInfo</span>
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
              <h2>签名前请求体</h2>
            </div>
          </div>
          <pre className="code-block">{formatJson(generatedRequest)}</pre>
        </aside>
      </div>

      <section className="result-grid">
        <div className="panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">Response</p>
              <h2>Sumsub 返回结果</h2>
            </div>
            <div className={`pill ${result?.success ? 'success' : ''}`}>
              {result ? (result.success ? 'success' : 'failed') : 'pending'}
            </div>
          </div>
          <pre className="code-block response-block">
            {result ? formatJson(result) : '提交请求后会显示 token、link、ttlInSecs 或错误信息。'}
          </pre>
          <div className="action-row">
            <button type="button" disabled={!result?.data?.token} onClick={launchWebSdk}>
              内嵌启动 WebSDK
            </button>
            <a
              className={`link-button ${result?.data?.link ? '' : 'disabled'}`}
              href={result?.data?.link || '#'}
              target="_blank"
              rel="noreferrer"
            >
              打开 WebSDK link
            </a>
          </div>
        </div>

        <div className="panel sdk-panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">Embedded WebSDK</p>
              <h2>内嵌验证容器</h2>
            </div>
            <div className={`pill ${sdkState === 'active' ? 'success' : ''}`}>{sdkState}</div>
          </div>
          <div id="sumsub-sdk-container" className="sdk-container">
            <span>等待 init token</span>
          </div>
        </div>
      </section>
    </main>
  )
}

export default App
