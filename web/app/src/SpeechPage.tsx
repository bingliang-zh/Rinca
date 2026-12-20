import styles from './SpeechPage.module.css';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import MenuItem from '@mui/material/MenuItem';
import {
  PageBody,
  Button,
  SquareSelect,
  SquareTextField,
  SquareTabs,
} from '@hub/shared';
import { buildTtsRequest, requestTtsAudio, restoreTtsOptions, ttsAudioDescriptor } from './ttsRequest';
import { useTtsSession } from './useTtsSession';
import { useConfig } from './config';
import { useT } from './i18n/i18n';
import {
  AZURE_SPEECH_OUTPUT_FORMATS,
  AZURE_SPEECH_DEFAULT_VOICE,
  SPEECH_DEFAULTS,
  OPENAI_TTS_VOICES,
  speechInstructionKey,
  restoreSpeechAdvancedDefaults,
  speechVoicesForModel,
  SPEECH_RESPONSE_FORMATS,
  loadSpeechOptions,
  saveSpeechOptions,
  type SpeechOptions,
  type SpeechResponseFormat,
} from './speechForm';
import { TtsHistoryPanel } from './TtsHistoryPanel';
import { TtsTextInputs } from './TtsTextInputs';
import { HelpTooltip } from './chat/HelpTooltip';
import { cacheTtsGeneration, getTtsHistoryAudio, type TtsHistoryEntry } from './ttsHistory';

export function SpeechPage({ token }: { token: string }) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const tab = location.pathname.endsWith('/history') ? 'history' : 'generate';
  const isHistoryTab = tab === 'history';
  const [historyVersion, setHistoryVersion] = useState(0);

  function resumeEntry(entry: TtsHistoryEntry) {
    navigate('/tts', { state: { ttsReloadEntry: entry } });
  }

  return (
    <>
      <SquareTabs
        idPrefix="tts"
        tabs={[
          { value: 'generate', label: t('tab.tts') },
          { value: 'history', label: t('tab.history') },
        ]}
        value={tab}
        onChange={(next) => navigate(next === 'history' ? '/tts/history' : '/tts')}
        ariaLabel={t('tab.a11y.tts')}
      />
      <PageBody isDocument={false}>
        {!isHistoryTab ? (
          <TtsGenerateWorkspace
            token={token}
            onGenerated={() => setHistoryVersion((version) => version + 1)}
          />
        ) : (
          <TtsHistoryPanel token={token} reloadKey={historyVersion} onResume={resumeEntry} />
        )}
      </PageBody>
    </>
  );
}

function TtsGenerateWorkspace({
  token,
  onGenerated,
}: {
  token: string;
  onGenerated: () => void;
}) {
  const t = useT();
  const cfg = useConfig(token);
  const location = useLocation();
  const navigate = useNavigate();
  const [options, setOptions] = useState<SpeechOptions>(loadSpeechOptions);
  const [input, setInput] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const session = useTtsSession(token);
  const { preview, error } = session;
  const busy = session.operation === 'generate';
  const reloadBusy = session.operation === 'resume';

  const models = cfg?.tts.models ?? [];
  const isBreeze = options.engine === 'breeze';
  const isAzureSpeech = options.engine === 'azure-speech';
  const azureSpeechEnabled = cfg?.azureSpeech?.enabled === true;
  const instructionKey = speechInstructionKey(options, cfg?.tts.capabilities);
  const voiceSuggestions = speechVoicesForModel(options.model, cfg?.tts.capabilities);
  const voiceLocale = /^([a-z]{2,3}-[A-Z]{2,3})-/.exec(options.voice.trim())?.[1];
  const voiceMismatch = isAzureSpeech && !!voiceLocale && voiceLocale !== options.locale.trim();
  const modelAvailable = isBreeze ? cfg?.breezeTts?.enabled === true : isAzureSpeech
    ? azureSpeechEnabled
    : models.length > 0 && models.includes(options.model);
  const maxInput = isAzureSpeech ? 5000 : 4096;

  useEffect(() => {
    if (!cfg || options.engine !== 'foundry') return;
    const nextModel = options.model && models.includes(options.model)
      ? options.model
      : (cfg.tts.defaultModel || models[0] || '');
    if (nextModel !== options.model) setOptions((current) => ({ ...current, model: nextModel }));
  }, [cfg, models, options.engine, options.model]);

  useEffect(() => {
    if (options.engine !== 'foundry' || !voiceSuggestions.length) return;
    setOptions((current) => OPENAI_TTS_VOICES.some((voice) => voice === current.voice)
      && !voiceSuggestions.includes(current.voice) ? { ...current, voice: 'alloy' } : current);
  }, [options.engine, options.model, voiceSuggestions]);

  useEffect(() => {
    saveSpeechOptions(options);
  }, [options]);

  useEffect(() => {
    const state = location.state as { ttsReloadEntry?: TtsHistoryEntry } | null;
    const entry = state?.ttsReloadEntry;
    if (!entry) return;
    setOptions((current) => restoreTtsOptions(current, entry));
    setInput(entry.input);
    setMoreOpen(false);
    void session.run('resume', async (signal) => ({
      blob: await getTtsHistoryAudio(token, entry.id, signal),
      audio: ttsAudioDescriptor(entry.outputFormat),
      name: `speech-${entry.id.slice(0, 8)}`,
      input: entry.input,
      details: {
        engine: entry.engine, model: entry.model, voice: entry.voice, format: entry.outputFormat,
        locale: typeof entry.parameters.locale === 'string' ? entry.parameters.locale : '',
      },
    }), { errorMessage: t('tts.history.playError') });
    navigate('/tts', { replace: true, state: null });
  // Consume each history-navigation state once; its audio operation has its own lifecycle.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

  function updateOption<K extends keyof SpeechOptions>(key: K, value: SpeechOptions[K]) {
    setOptions((current) => ({ ...current, [key]: value }));
  }

  function newGeneration() {
    session.reset();
    setInput('');
    setOptions({ ...SPEECH_DEFAULTS });
    setMoreOpen(false);
  }

  function restoreAdvancedDefaults() {
    setOptions(restoreSpeechAdvancedDefaults);
  }

  const canGenerate = modelAvailable && !!input.trim() && input.length <= maxInput && !voiceMismatch
    && (!isAzureSpeech || (!!options.voice.trim() && !!options.locale.trim()));

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canGenerate || session.busy) return;
    const request = buildTtsRequest(options, input, cfg);
    await session.run('generate', async (signal) => {
      let historyId: string | null = null;
      const blob = await requestTtsAudio(token, request, (id) => { historyId = id; }, signal);
      void cacheTtsGeneration(token, historyId, blob);
      return {
        blob, audio: request.audio, input,
        name: `speech-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
        details: request.details,
      };
    }, { onSuccess: onGenerated });
  }

  return (
    <div className={styles['tts-workbench']}>
      <section className={styles['tts-preview-panel']} aria-label={t('tts.result.title')} aria-busy={busy}>
        {preview ? (
          <div className={styles['tts-result']} aria-live="polite">
            <audio controls src={preview.url} aria-label={t('tts.result.player')} />
            <p className={styles['tts-transcript']} aria-label={t('tts.result.transcript')}>{preview.input}</p>
            <code>
              {preview.details.engine === 'breeze'
                ? `${t('tts.engine.breeze')} · ${preview.details.voice} · PCM 24 kHz`
                : preview.details.engine === 'azure-speech'
                ? `${t('tts.engine.azureSpeech')} · ${preview.details.voice} · ${preview.details.locale} · ${preview.details.format}`
                : `${preview.details.model} · ${preview.details.voice} · ${preview.details.format}`}
            </code>
            <div className={styles['tts-preview-actions']}>
              <a className={styles['tts-download']} href={preview.url} download={preview.name}>{t('common.download')}</a>
            </div>
          </div>
        ) : (
          <audio controls preload="none" aria-disabled="true" aria-label={t('tts.result.player')} />
        )}
      </section>

      <form className={`${styles['tts-workspace']}${moreOpen ? ` ${styles['tts-workspace--expanded']}` : ''}`} onSubmit={(event) => void onSubmit(event)}>
        <TtsTextInputs
          text={input}
          maxTextLength={maxInput}
          onTextChange={setInput}
          instruction={instructionKey ? {
            label: t(isBreeze ? 'tts.breeze.instruction' : 'tts.field.instructions'),
            placeholder: t(isBreeze ? 'tts.breeze.instruction.placeholder' : 'tts.field.instructions.placeholder'),
            value: options[instructionKey],
            onChange: (value) => updateOption(instructionKey, value),
          } : undefined}
        />

        <div className={styles['tts-params']}>
          <div className={styles['tts-row']}>
            <span className={styles['tts-label']} id="tts-field-engine">{t('tts.field.engine')}</span>
            <div className={`${styles['tts-ctl']} ${styles['tts-engine-ctl']}`}>
              <SquareSelect
                labelId="tts-field-engine"
                value={options.engine}
                onChange={(value) => {
                  const engine = value as SpeechOptions['engine'];
                  setOptions((current) => ({
                    ...current,
                    engine,
                    voice: engine === 'azure-speech' ? AZURE_SPEECH_DEFAULT_VOICE : 'alloy',
                    ...(engine === 'azure-speech' ? { locale: 'zh-CN', style: '' } : {}),
                    speed: engine === 'azure-speech'
                      ? Math.min(2, Math.max(0.5, current.speed))
                      : Math.min(4, Math.max(0.25, current.speed)),
                  }));
                  session.clearError();
                }}
              >
                <MenuItem value="foundry">{t('tts.engine.foundry')}</MenuItem>
                <MenuItem value="azure-speech">{t('tts.engine.azureSpeech')}</MenuItem>
                <MenuItem value="breeze">{t('tts.engine.breeze')}</MenuItem>
              </SquareSelect>
              {isBreeze && (
                <HelpTooltip label={t('usage.cardHelp', { label: t('tts.engine.breeze') })} tooltipClassName="tts-engine-info">
                  <span><strong>{t('tts.field.model')}</strong><code>{cfg?.breezeTts?.model ?? 'BreezeBlue/Breeze-TTS-2'}</code></span>
                  <span><strong>{t('tts.breeze.speaker')}</strong><code>S0</code></span>
                  <span><strong>{t('tts.field.format')}</strong><code>PCM · 24 kHz · s16le</code></span>
                  <span>{t('tts.breeze.engine.hint')}</span>
                </HelpTooltip>
              )}
            </div>
          </div>

          {!modelAvailable && (
            <div className={styles['tts-empty-state']} role="status">
              <strong>{isBreeze ? t('tts.breeze.unavailable') : isAzureSpeech ? t('tts.azure.unavailable.title') : t('tts.empty.title')}</strong>
              <p>{isBreeze ? t('tts.breeze.unavailable.description') : isAzureSpeech ? t('tts.azure.unavailable.description') : t('tts.empty.description')}</p>
            </div>
          )}
          {!isAzureSpeech && !isBreeze && (
            <div className={styles['tts-row']}>
              <span className={styles['tts-label']} id="tts-field-model">{t('tts.field.model')}</span>
              <div className={styles['tts-ctl']}>
                <SquareSelect
                  labelId="tts-field-model"
                  value={options.model}
                  disabled={!cfg || models.length === 0}
                  onChange={(value) => updateOption('model', value)}
                >
                  {models.map((model) => <MenuItem key={model} value={model}>{model}</MenuItem>)}
                </SquareSelect>
              </div>
            </div>
          )}
          {!isBreeze && <>
          <div className={styles['tts-row']}>
            <span className={styles['tts-label']} id="tts-field-voice">
              {t('tts.field.voice')}
              {isAzureSpeech && (
                <HelpTooltip label={t('usage.cardHelp', { label: t('tts.field.voice') })}>
                  {t('tts.azure.field.voice.hint')}{' '}
                  <a href="https://speech.microsoft.com/portal/voicegallery" target="_blank" rel="noopener noreferrer">{t('tts.azure.voice.gallery')}</a>
                </HelpTooltip>
              )}
            </span>
            <div className={styles['tts-ctl']}>
              {!isAzureSpeech ? (
                <>
                <SquareTextField
                  value={options.voice}
                  onChange={(event) => updateOption('voice', event.target.value.slice(0, 100))}
                  inputProps={{ list: 'tts-voice-presets', maxLength: 100, 'aria-label': t('tts.field.voice') }}
                />
                <datalist id="tts-voice-presets">
                  {voiceSuggestions.map((voice) => <option key={voice} value={voice} />)}
                </datalist>
                </>
              ) : (
                <>
                <SquareTextField
                  value={options.voice}
                  onChange={(event) => updateOption('voice', event.target.value.slice(0, 120))}
                  inputProps={{ maxLength: 120, 'aria-label': t('tts.field.voice') }}
                />
                {voiceMismatch && <small className={styles['tts-voice-warning']} role="alert">{t('tts.azure.voiceMismatch')}</small>}
                </>
              )}
            </div>
          </div>
          <div className={styles['tts-row']}>
            <span className={styles['tts-label']} id="tts-field-format">{t('tts.field.format')}</span>
            <div className={styles['tts-ctl']}>
              {!isAzureSpeech ? (
              <SquareSelect
                labelId="tts-field-format"
                value={options.response_format}
                onChange={(value) => updateOption('response_format', value as SpeechResponseFormat)}
              >
                {SPEECH_RESPONSE_FORMATS.map((format) => <MenuItem key={format} value={format}>{format}</MenuItem>)}
              </SquareSelect>
              ) : (
              <SquareSelect
                labelId="tts-field-format"
                value={options.azure_output_format}
                onChange={(value) => updateOption('azure_output_format', value as SpeechOptions['azure_output_format'])}
              >
                {AZURE_SPEECH_OUTPUT_FORMATS.map((format) => <MenuItem key={format} value={format}>{format}</MenuItem>)}
              </SquareSelect>
              )}
            </div>
          </div>          </>}
        </div>

        <div className={styles['tts-more-row']}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={styles['tts-more-toggle']}
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((open) => !open)}
          >
            {moreOpen ? t('tts.fewerParameters') : t('tts.moreParameters')}
          </Button>
          {moreOpen && (
            <Button type="button" variant="outline" size="sm" onClick={restoreAdvancedDefaults}>
              {t('common.restoreDefaults')}
            </Button>
          )}
        </div>

        {moreOpen && (
          <div className={styles['tts-advanced']}>
              {isBreeze && <>
                <div className={styles['tts-row']}><span className={styles['tts-label']}>{t('tts.breeze.cfg')}</span><div className={styles['tts-ctl']}><SquareTextField
                  value={options.breeze_cfg_scale} inputProps={{ type: 'number', min: 0.1, max: 10, step: 0.1, 'aria-label': t('tts.breeze.cfg') }}
                  onChange={(event) => { const value = Number(event.target.value); if (Number.isFinite(value) && value > 0 && value <= 10) updateOption('breeze_cfg_scale', value); }} /></div></div>
                <div className={styles['tts-row']}><span className={styles['tts-label']}>{t('tts.breeze.seed')}</span><div className={styles['tts-ctl']}><SquareTextField
                  value={options.breeze_seed} inputProps={{ type: 'number', min: 0, max: 2147483647, step: 1, 'aria-label': t('tts.breeze.seed') }}
                  onChange={(event) => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 0 && value <= 2147483647) updateOption('breeze_seed', value); }} /></div></div>
              </>}
              {!isBreeze && <>
              <div className={styles['tts-row']}>
                <span className={styles['tts-label']} id="tts-field-speed">{t('tts.field.speed')}</span>
                <div className={styles['tts-ctl']}><SquareTextField
                  inputProps={{
                    type: 'number',
                    min: isAzureSpeech ? 0.5 : 0.25,
                    max: isAzureSpeech ? 2 : 4,
                    step: 0.05,
                    'aria-label': t('tts.field.speed'),
                  }}
                  value={options.speed}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    if (Number.isFinite(next)) {
                      updateOption('speed', Math.min(isAzureSpeech ? 2 : 4, Math.max(isAzureSpeech ? 0.5 : 0.25, next)));
                    }
                  }}
                /></div>
              </div>
              {isAzureSpeech && (
                <>
                  <div className={styles['tts-row']}>
                    <span className={styles['tts-label']} id="tts-field-locale">{t('tts.azure.field.locale')}</span>
                    <div className={styles['tts-ctl']}><SquareTextField
                      value={options.locale}
                      onChange={(event) => updateOption('locale', event.target.value.slice(0, 40))}
                      inputProps={{ maxLength: 40, 'aria-label': t('tts.azure.field.locale') }}
                    />
                    </div>
                  </div>
                  <div className={styles['tts-row']}>
                    <span className={styles['tts-label']} id="tts-field-style">{t('tts.azure.field.style')}</span>
                    <div className={styles['tts-ctl']}><SquareTextField
                      value={options.style}
                      onChange={(event) => updateOption('style', event.target.value.slice(0, 40))}
                      inputProps={{ maxLength: 40, 'aria-label': t('tts.azure.field.style') }}
                    />
                    </div>
                  </div>
                  <div className={styles['tts-row']}>
                    <span className={styles['tts-label']} id="tts-field-pitch">{t('tts.azure.field.pitch')}</span>
                    <div className={styles['tts-ctl']}><SquareTextField
                      inputProps={{ type: 'number', min: -50, max: 50, step: 1, 'aria-label': t('tts.azure.field.pitch') }}
                      value={options.pitch}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (Number.isInteger(next)) updateOption('pitch', Math.min(50, Math.max(-50, next)));
                      }}
                    /></div>
                  </div>
                  <div className={styles['tts-row']}>
                    <span className={styles['tts-label']} id="tts-field-volume">{t('tts.azure.field.volume')}</span>
                    <div className={styles['tts-ctl']}><SquareTextField
                      inputProps={{ type: 'number', min: -50, max: 50, step: 1, 'aria-label': t('tts.azure.field.volume') }}
                      value={options.volume}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (Number.isInteger(next)) updateOption('volume', Math.min(50, Math.max(-50, next)));
                      }}
                    /></div>
                  </div>
                </>
              )}
              </>}
          </div>
        )}

        {error && <div className={`error-box ${styles['tts-error']}`} role="alert">{error}</div>}
        <div className={styles['tts-actions']}>
          <div className={styles['tts-action-buttons']}>
            <Button type="button" variant="outline" disabled={busy} onClick={newGeneration}>
              {t('common.new')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={session.busy || !canGenerate}
            >
              {busy || reloadBusy ? t('common.loading') : t('tts.button.generate')}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
