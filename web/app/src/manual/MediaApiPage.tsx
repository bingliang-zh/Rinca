import styles from '../manual.module.css';
import { useState } from 'react';
import {
  PageBody,
  SquareTabs,
} from '@hub/shared';
import { useT } from '../i18n/i18n';
import { CopyBlock } from './Code';

const BREEZE_FIELDS = ['text', 'instruction', 'cfg_scale', 'seed'] as const;

function pageOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export function MediaApiPage() {
  const t = useT();
  const origin = pageOrigin();
  const [tab, setTab] = useState<'image' | 'tts'>('image');

const imageExample = `curl -sS -X POST '${origin}/api/image/gen' \\
  -H "Authorization: Bearer $AI_PROXY_HUB_API_KEY" \\
  -F 'model=IMAGE_MODEL_FROM_CONFIG' \\
  -F 'prompt=A small red paper kite against a clear blue sky.' \\
  -F 'size=1024x1024' -F 'quality=low' -F 'output_format=png' -F 'n=1' \\
  -o image-response.json

# Optional reference images: add -F 'image=@reference.png' (repeat for multiple images).
# Decode the first result:
python3 -c 'import base64,json; r=json.load(open("image-response.json")); open("image.png","wb").write(base64.b64decode(r["data"][0]["b64_json"]))'`;

const azureSpeechExample = `curl -sS -X POST '${origin}/api/tts/azure-speech' \\
  -H "Authorization: Bearer $AI_PROXY_HUB_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "input": "Hello world.",
    "voice": "zh-CN-XiaoxiaoMultilingualNeural",
    "locale": "zh-CN",
    "output_format": "mp3",
    "speed": 1
  }' --output speech.mp3`;

const foundrySpeechExample = `curl -sS -X POST '${origin}/api/tts/foundry' \\
  -H "Authorization: Bearer $AI_PROXY_HUB_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{
    "model": "TTS_MODEL_FROM_EXTRA",
    "input": "Hello world.",
    "voice": "alloy",
    "response_format": "mp3",
    "speed": 1
  }' --output speech.mp3`;

const breezeSpeechExample = `curl --fail-with-body -sS '${origin}/api/tts/breeze' \\
  -H "Authorization: Bearer $AI_PROXY_HUB_API_KEY" \\
  --form-string 'text=Hello from Breeze.' \\
  --form-string 'instruction=A warm, clear narrator speaking at a natural pace.' \\
  --form-string 'cfg_scale=4' \\
  --form-string 'seed=42' \\
  --dump-header speech-headers.txt \\
  --output speech.pcm`;

const breezeWavExample = `# Run only after a successful synthesis response (HTTP 200, audio/pcm).
python3 - <<'PY'
from pathlib import Path
import wave

with wave.open("speech.wav", "wb") as audio:
    audio.setnchannels(1)
    audio.setsampwidth(2)
    audio.setframerate(24000)
    audio.writeframes(Path("speech.pcm").read_bytes())
PY`;

const listModelsExample = `curl -sS '${origin}/api/image/config' \\
  -H "Authorization: Bearer $AI_PROXY_HUB_API_KEY"`;

  return (
    <>
      <SquareTabs
        idPrefix="media-api"
        tabs={[
          { value: 'image', label: t('manual.mediaApi.tab.image') },
          { value: 'tts', label: t('manual.mediaApi.tab.tts') },
        ]}
        value={tab}
        onChange={(value) => setTab(value === 'tts' ? 'tts' : 'image')}
        ariaLabel={t('manual.mediaApi.tab.label')}
      />
      <PageBody isDocument={true}>
        <div className={`${styles['manual-page']} media-api-manual-page`} role="tabpanel" aria-labelledby={`media-api-tab-${tab}`}>
          <p className={styles['manual-intro']}>{t('manual.mediaApi.intro')}</p>

          <section>
            <h3>{t('manual.mediaApi.auth.title')}</h3>
            <p>{t('manual.mediaApi.auth.body')}</p>
            <CopyBlock code={`export AI_PROXY_HUB_API_KEY='CPX_REPLACE_WITH_YOUR_KEY'
# Do not commit or share this key.`} />
          </section>

          {tab === 'image' ? <section>
            <h3>{t('manual.mediaApi.image.title')}</h3>
            <p>{t('manual.mediaApi.image.body')}</p>
            <CopyBlock code={listModelsExample} />
            <CopyBlock code={imageExample} />
            <p>{t('manual.mediaApi.image.response')}</p>
          </section> : <>

            <section>
              <h3>{t('manual.mediaApi.azure.title')}</h3>
              <p>{t('manual.mediaApi.azure.body')}</p>
              <CopyBlock code={azureSpeechExample} />
              <p>{t('manual.mediaApi.azure.response')}</p>
            </section>

            <section>
              <h3>{t('manual.mediaApi.foundry.title')}</h3>
              <p>{t('manual.mediaApi.foundry.body')}</p>
              <CopyBlock code={foundrySpeechExample} />
              <p>{t('manual.mediaApi.foundry.response')}</p>
            </section>

            <section>
              <h3>{t('manual.mediaApi.breeze.title')}</h3>
              <p>{t('manual.mediaApi.breeze.body')}</p>
              <CopyBlock code={listModelsExample.replace('/api/image/config', '/api/tts/config')} />
              <table className={`${styles['manual-table']} ${styles['manual-api-table']}`}>
                <thead><tr><th>{t('manual.mediaApi.breeze.field')}</th><th>{t('manual.mediaApi.breeze.limits')}</th></tr></thead>
                <tbody>
                  {BREEZE_FIELDS.map((field) => (
                    <tr key={field}><td><code>{field}</code></td><td>{t(`manual.mediaApi.breeze.${field}`)}</td></tr>
                  ))}
                </tbody>
              </table>
              <p>{t('manual.mediaApi.breeze.request')}</p>
              <CopyBlock code={breezeSpeechExample} />
              <p>{t('manual.mediaApi.breeze.response')}</p>
              <CopyBlock code={breezeWavExample} />
              <p>{t('manual.mediaApi.breeze.history')}</p>
              <p><a href="/admin/services">{t('manual.mediaApi.breeze.settings')}</a>{' '}{t('manual.mediaApi.breeze.setup')}</p>
              <p>{t('manual.mediaApi.breeze.errors')}</p>
              <p>{t('manual.mediaApi.breeze.license')}</p>
            </section>
          </>}
        </div>
      </PageBody>
    </>
  );
}
