async function checkHealth() {
  try {
    const d = await fetch('/health').then(r => r.json());
    const ok = d.status === 'ok';
    document.getElementById('hdot').className = `hdot ${ok ? 'ok' : 'er'}`;
    document.getElementById('htext').textContent = ok
      ? `后端服务正常 · Token ${d.config?.tokenConfigured ? '✅' : '❌'} · Secret ${d.config?.secretConfigured ? '✅' : '❌'} · ${new Date().toLocaleTimeString()}`
      : '后端服务异常';
  } catch {
    document.getElementById('hdot').className = 'hdot er';
    document.getElementById('htext').textContent = '无法连接后端服务，请确认 Docker 容器正在运行';
  }
}
window.onload = checkHealth;
