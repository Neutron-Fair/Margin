import { useEffect, useState } from 'react';
import { getSecret, setSecret, migrateLegacySecrets } from '../../store/secrets.ts';
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from '../../store/storage.ts';
import { pingAi, type AiConfig } from '../../ai/client.ts';

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
}

function SettingField({
  label,
  value,
  onChange,
  placeholder,
  type = 'text',
  disabled = false,
  hint,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <div className="setting-row">
      <span className="label">{label}</span>
      <div className="field">
        <div className="field-box">
          <input
            type={type}
            value={value}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
            style={type === 'password' ? { fontFamily: 'monospace', textAlign: 'left' } : undefined}
          />
        </div>
        {hint ? (
          <div className="field-error" style={{ color: 'var(--ink-3)' }}>
            {hint}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsPanel({ onClose, onToast }: Props) {
  const [s, setS] = useState<Settings>(() => loadSettings());
  const [ping, setPing] = useState('');
  const [saving, setSaving] = useState(false);
  const [secretError, setSecretError] = useState('');
  /** 系统安全存储是否可用。浏览器里不可用，但普通设置仍必须能保存。 */
  const [secureStore, setSecureStore] = useState(false);
  const [storeWarn, setStoreWarn] = useState('');
  const [aiKey, setAiKey] = useState('');
  const [ocrKey, setOcrKey] = useState('');
  const [aiChanged, setAiChanged] = useState(false);
  const [ocrChanged, setOcrChanged] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        await migrateLegacySecrets();
        const [a, o] = await Promise.all([getSecret('ai', s.ai.baseUrl), getSecret('ocr', s.ocr.cloudBaseUrl)]);
        if (!active) return;
        setAiKey(a);
        setOcrKey(o);
        setSecureStore(true);
      } catch {
        /*
         * 纯浏览器（以及任何没有安全存储的环境）不应阻断设置页：
         * 以前这里只留下 secretError，`loaded` 恒为 false，点保存直接抛
         * 「安全存储未就绪」→ 连「识图方式」这种普通开关都改不了。
         */
        if (!active) return;
        setSecureStore(false);
        setStoreWarn(
          '当前环境没有系统安全密钥存储：接口地址、模型、识图方式等普通设置可正常保存，API Key 无法保存（桌面版 / 安卓版支持）。',
        );
      }
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setAi = (k: keyof Settings['ai'], v: string) => setS((p) => ({ ...p, ai: { ...p.ai, [k]: v } }));
  const setOcr = (k: keyof Settings['ocr'], v: string) => setS((p) => ({ ...p, ocr: { ...p.ocr, [k]: v } }));

  const useDeepSeekDefaults = () => {
    setS((p) => ({
      ...p,
      ai: { ...p.ai, baseUrl: DEFAULT_SETTINGS.ai.baseUrl, model: DEFAULT_SETTINGS.ai.model },
    }));
    // 密钥按接口地址绑定：换了地址旧 key 取不到，必须让用户重新填。
    setAiKey('');
    setAiChanged(false);
    onToast('已填入 DeepSeek 默认地址与模型，请重新填写 API Key 后保存');
  };

  const doSave = async () => {
    setSaving(true);
    setSecretError('');
    const skipped: string[] = [];
    try {
      if (secureStore) {
        if (aiChanged) await setSecret('ai', s.ai.baseUrl, aiKey);
        if (ocrChanged) await setSecret('ocr', s.ocr.cloudBaseUrl, ocrKey);
      } else if ((aiChanged && aiKey.trim()) || (ocrChanged && ocrKey.trim())) {
        skipped.push('API Key 未保存');
      }
      saveSettings({ ...s, ai: { ...s.ai, apiKey: '' }, ocr: { ...s.ocr, cloudApiKey: '' } });
      setAiChanged(false);
      setOcrChanged(false);
      onToast(skipped.length ? `普通设置已保存；${skipped.join('、')}（当前环境不支持安全存储）` : '设置已保存');
    } catch (e) {
      setSecretError(e instanceof Error ? e.message : '密钥保存失败');
    } finally {
      setSaving(false);
    }
  };

  const doPing = async () => {
    setPing('测试中…');
    let key = aiKey;
    if (secureStore && !aiChanged) {
      try {
        key = await getSecret('ai', s.ai.baseUrl);
      } catch (e) {
        setPing(`✗ ${e instanceof Error ? e.message : '安全存储不可用'}`);
        return;
      }
    }
    if (!key.trim()) {
      setPing('✗ 没有可用的 API Key：请先填写并保存');
      return;
    }
    const cfg: AiConfig = { baseUrl: s.ai.baseUrl, apiKey: key, model: s.ai.model };
    const r = await pingAi(cfg);
    setPing(r.ok ? `✓ ${r.message} · ${r.ms}ms` : `✗ ${r.message}`);
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="设置">
        <div className="sheet-head">
          <span className="sheet-title">
            <span className="bracket">SETTINGS</span>
            设置
          </span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>

        <div className="sheet-body">
          {storeWarn && <div className="note note-warn">{storeWarn}</div>}
          {secretError && <div className="note note-warn">{secretError}</div>}
          <div className="label" style={{ color: 'var(--accent)', marginBottom: 4 }}>
            AI 接口 · OpenAI 兼容
          </div>
          <SettingField
            label="接口地址"
            value={s.ai.baseUrl}
            onChange={(v) => {
              setAi('baseUrl', v);
              setAiKey('');
              setAiChanged(false);
            }}
            placeholder="https://api.deepseek.com/v1"
          />
          <SettingField
            label="API Key"
            value={aiKey}
            onChange={(v) => {
              setAiKey(v);
              setAiChanged(true);
            }}
            type="password"
            placeholder={secureStore ? '保存于系统安全存储，调用时发送给该服务商' : '当前环境不支持安全存储，无法保存密钥'}
            disabled={!secureStore}
          />
          <SettingField
            label="模型"
            value={s.ai.model}
            onChange={(v) => setAi('model', v)}
            placeholder="deepseek-chat"
            hint="支持 deepseek-chat（通用）与 deepseek-reasoner（推理更强、更慢）"
          />
          <div className="setting-row">
            <span className="label">快捷</span>
            <div style={{ flex: 1, paddingTop: 6, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-ghost" onClick={useDeepSeekDefaults}>
                填入 DeepSeek 默认值
              </button>
              <button type="button" className="btn" onClick={doPing}>
                测试连接
              </button>
            </div>
          </div>
          {ping && (
            <div className={`note ${ping.startsWith('✓') ? 'note-info' : 'note-warn'}`}>
              <span className="note-mark" />
              <span>{ping}</span>
            </div>
          )}

          <hr className="hair" style={{ margin: '18px 0' }} />

          <div className="label" style={{ color: 'var(--accent)', marginBottom: 4 }}>
            识图 · 云端视觉
          </div>
          <div className="setting-row">
            <span className="label">识图方式</span>
            <div className="field">
              <div className="field-box">
                <select value={s.ocr.mode} onChange={(e) => setOcr('mode', e.target.value as 'local' | 'cloud')}>
                  <option value="local">本地识别（tesseract，语言包内置）</option>
                  <option value="cloud">云端视觉识别（需配置，更准）</option>
                </select>
              </div>
            </div>
          </div>
          {s.ocr.mode === 'cloud' && (
            <>
              <SettingField
                label="视觉接口"
                value={s.ocr.cloudBaseUrl}
                onChange={(v) => {
                  setOcr('cloudBaseUrl', v);
                  setOcrKey('');
                  setOcrChanged(false);
                }}
                placeholder="https://token-plan-cn.xiaomimimo.com/v1"
                hint="云端识图必须换成支持视觉（Vision）的模型服务；DeepSeek 文本接口不支持图片输入，不要填 DeepSeek 地址。"
              />
              <SettingField
                label="视觉 Key"
                value={ocrKey}
                onChange={(v) => {
                  setOcrKey(v);
                  setOcrChanged(true);
                }}
                type="password"
                placeholder={secureStore ? '独立配置视觉服务密钥' : '当前环境不支持安全存储，无法保存密钥'}
                disabled={!secureStore}
              />
              <SettingField
                label="视觉模型"
                value={s.ocr.cloudModel}
                onChange={(v) => setOcr('cloudModel', v)}
                placeholder="mimo-v2.6-pro"
              />
            </>
          )}

          <div className="note" style={{ marginTop: 16 }}>
            <span className="note-mark" />
            <span>
              密钥使用系统安全存储，并绑定对应接口地址；不可用时密钥无法保存，但普通设置照常生效。AI 和云端识图请求会将密钥发送给所配置的服务商。
            </span>
          </div>
        </div>

        <div className="sheet-foot">
          <button type="button" className="btn btn-solid" onClick={doSave} disabled={saving}>
            {saving ? '已保存' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
}
