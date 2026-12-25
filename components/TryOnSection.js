'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { prepareImageFile } from '@/lib/image';

const API_BASE = '/api/tryons';
const POLL_INTERVAL_MS = 2500;
const MAX_POLL_DELAY_MS = 15000;
const POLL_REQUEST_TIMEOUT_MS = 20000;
const MAX_POLL_FAILURES = 5;
const POLL_GIVE_UP_MS = 3 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 50000;
const MAX_TITLE_LENGTH = 120;

const PHOTO_ACCEPT =
  'image/jpeg,image/png,image/webp,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.heic,.heif';

const PHOTO_FIELDS = {
  person: {
    label: 'Person photo',
    title: 'Add photo',
    hint: 'Full-length, facing camera',
  },
  garment: {
    label: 'Garment photo',
    title: 'Add photo',
    hint: 'Flat or on a hanger',
  },
};

const PROGRESS_STEPS = ['Upload photos', 'Start try-on', 'Create preview'];

class ApiClientError extends Error {
  constructor(message, { code = 'REQUEST_FAILED', status = 0 } = {}) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
  }
}

async function getAccessToken() {
  let session = null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    session = data?.session;
  } catch {
    throw new ApiClientError('Your session could not be checked. Please log in again.', {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  if (!session?.access_token) {
    throw new ApiClientError('Your session has expired. Please log in again.', {
      code: 'UNAUTHORIZED',
      status: 401,
    });
  }
  return session.access_token;
}

/**
 * fetch wrapper for our try-on API routes. Adds the Supabase bearer token,
 * disables caching, parses JSON errors and puts a ceiling on each request.
 */
async function apiRequest(path, { signal, timeoutMs = REQUEST_TIMEOUT_MS, ...options } = {}) {
  const token = await getAccessToken();

  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let res;
  try {
    res = await fetch(path, {
      ...options,
      cache: 'no-store',
      headers: {
        ...(options.headers || {}),
        Authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timedOut) {
      throw new ApiClientError('The server is taking too long to respond. Please try again.', {
        code: 'TIMEOUT',
      });
    }
    throw new ApiClientError('Could not reach the server. Check your connection and try again.', {
      code: 'NETWORK_ERROR',
    });
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', abortFromCaller);
  }

  let payload = null;
  try {
    const text = await res.text();
    if (text) payload = JSON.parse(text);
  } catch {
    payload = null;
  }

  if (!res.ok) {
    let message = payload && typeof payload.error === 'string' && payload.error ? payload.error : null;
    if (!message) {
      if (res.status === 413) message = 'That photo is too large. Try a smaller image.';
      else if (res.status === 429) message = 'Too many requests right now. Please wait a moment and try again.';
      else if (res.status >= 500) message = 'The preview service is busy right now. Please try again in a moment.';
      else message = 'Something went wrong. Please try again.';
    }
    throw new ApiClientError(message, {
      code: typeof payload?.code === 'string' && payload.code ? payload.code : `HTTP_${res.status}`,
      status: res.status,
    });
  }

  return payload ?? {};
}

async function uploadPhoto(kind, blob, clientId) {
  const form = new FormData();
  form.append('clientId', clientId);
  form.append('file', blob, `${kind === 'person' ? 'person' : 'garment'}.jpg`);
  return apiRequest(`${API_BASE}/upload`, { method: 'POST', body: form });
}

function formatClock(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  return `${Math.floor(totalSeconds / 60)}m ${String(totalSeconds % 60).padStart(2, '0')}s`;
}

function formatWhen(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const sameYear = date.getFullYear() === new Date().getFullYear();
  try {
    return date.toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toLocaleDateString();
  }
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12.5l4.2 4.2L19 6.8" />
    </svg>
  );
}

function SparkIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z" />
      <path d="M18.5 15.5l.7 2.3 2.3.7-2.3.7-.7 2.3-.7-2.3-2.3-.7 2.3-.7.7-2.3z" />
    </svg>
  );
}

export default function TryOnSection({ clientId, clientName = 'this client' }) {
  const [tryons, setTryons] = useState([]);
  const [loadingList, setLoadingList] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState('');
  const [mockMode, setMockMode] = useState(false);

  const [person, setPerson] = useState(null);
  const [garment, setGarment] = useState(null);
  const [preparing, setPreparing] = useState({ person: false, garment: false });
  const [photoError, setPhotoError] = useState('');
  const [title, setTitle] = useState('');
  const [consent, setConsent] = useState(false);
  const [formError, setFormError] = useState('');
  const [successNote, setSuccessNote] = useState('');

  const [activeId, setActiveId] = useState(null);
  const [stage, setStage] = useState('idle');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pollBlocked, setPollBlocked] = useState(false);
  const [pollError, setPollError] = useState('');
  const [pollNotice, setPollNotice] = useState('');

  const personInputRef = useRef(null);
  const garmentInputRef = useRef(null);
  const startedAtRef = useRef(0);
  const mountedRef = useRef(true);
  const prepSeqRef = useRef({ person: 0, garment: 0 });
  const pollFailuresRef = useRef(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Revoke preview object URLs when a photo is replaced, cleared or unmounted.
  useEffect(() => {
    const url = person?.previewUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [person?.previewUrl]);

  useEffect(() => {
    const url = garment?.previewUrl;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [garment?.previewUrl]);

  const activeRow = activeId ? tryons.find((t) => t.id === activeId) : null;
  const pendingKey = tryons
    .filter((t) => t.status === 'pending')
    .map((t) => t.id)
    .join(',');
  const busy = stage !== 'idle';
  const showProgress =
    stage === 'uploading' ||
    stage === 'starting' ||
    (stage === 'polling' && (!activeRow || activeRow.status === 'pending'));
  const activePendingId = activeRow?.status === 'pending' ? activeRow.id : null;
  const visibleTryons = activePendingId
    ? tryons.filter((t) => t.id !== activePendingId)
    : tryons;
  const elapsedMs = stage === 'idle' ? 0 : Math.max(0, nowMs - startedAtRef.current);
  const stageIndex = stage === 'uploading' ? 0 : stage === 'starting' ? 1 : 2;

  const loadTryons = useCallback(
    async (mode = 'refresh') => {
      if (mode === 'initial') setLoadingList(true);
      else if (mode === 'refresh') setRefreshing(true);
      try {
        const data = await apiRequest(`${API_BASE}?clientId=${encodeURIComponent(clientId)}`);
        if (!mountedRef.current) return false;
        setTryons(Array.isArray(data.tryons) ? data.tryons : []);
        setMockMode(Boolean(data.mock));
        setListError('');
        setNowMs(Date.now());
        return true;
      } catch (err) {
        if (!mountedRef.current) return false;
        if (mode !== 'background') {
          setListError(err?.message || 'Could not load saved previews.');
        }
        return false;
      } finally {
        if (mountedRef.current) {
          if (mode === 'initial') setLoadingList(false);
          else if (mode === 'refresh') setRefreshing(false);
        }
      }
    },
    [clientId]
  );

  useEffect(() => {
    if (clientId) loadTryons('initial');
  }, [clientId, loadTryons]);

  // Keep the elapsed timer moving while submitting or while a pending row exists.
  useEffect(() => {
    if (stage === 'idle' && !pendingKey) return undefined;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [stage, pendingKey]);

  // No pending rows means no polling notices/errors to keep showing.
  useEffect(() => {
    if (pendingKey) return;
    pollFailuresRef.current.clear();
    setPollNotice('');
    setPollError('');
    setPollBlocked(false);
  }, [pendingKey]);

  // Poll every pending preview (including ones resumed from the server after a
  // reload). One run is sequential; a new run starts when the pending set changes.
  useEffect(() => {
    if (!pendingKey || pollBlocked) return undefined;
    const ids = pendingKey.split(',');
    const startedAt = Date.now();
    let cancelled = false;
    let timer = null;
    let currentController = null;
    let consecutiveFailures = 0;
    const failures = pollFailuresRef.current;
    for (const key of Array.from(failures.keys())) {
      if (!ids.includes(key)) failures.delete(key);
    }

    // Leave the pending row in the list. Clearing the active id unlocks the form
    // so the user can start another preview or check this one later.
    function stopPolling(message) {
      if (cancelled) return;
      setPollNotice('');
      setPollError(message);
      setPollBlocked(true);
      setActiveId(null);
      setStage('idle');
    }

    async function pollPending() {
      if (Date.now() - startedAt >= POLL_GIVE_UP_MS) {
        stopPolling('We stopped checking this preview. It is still saved — use Refresh to check it later.');
        return;
      }

      let delay = POLL_INTERVAL_MS;
      let sawFailure = false;
      let sawResponse = false;

      for (const id of ids) {
        if (cancelled) return;
        const controller = new AbortController();
        currentController = controller;
        try {
          const data = await apiRequest(`${API_BASE}/${id}`, {
            signal: controller.signal,
            timeoutMs: POLL_REQUEST_TIMEOUT_MS,
          });
          if (cancelled) return;
          sawResponse = true;
          failures.delete(id);
          if (data?.tryon?.id) {
            const incoming = data.tryon;
            setTryons((prev) => {
              const index = prev.findIndex((t) => t.id === incoming.id);
              if (index === -1) return prev;
              const next = prev.slice();
              next[index] = incoming;
              return next;
            });
          }
          if (typeof data?.mock === 'boolean') setMockMode(data.mock);
          const retryAfter = Number(data?.retryAfterMs);
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            delay = Math.max(delay, Math.min(retryAfter + 250, MAX_POLL_DELAY_MS));
          }
        } catch (err) {
          if (cancelled) return;
          if (err?.name === 'AbortError') return;
          if (err?.status === 401 || err?.code === 'UNAUTHORIZED') {
            stopPolling('Your session has expired. Please log in again.');
            return;
          }
          if (err?.status === 404 || err?.code === 'TRYON_NOT_FOUND') {
            failures.delete(id);
            setTryons((prev) => prev.filter((t) => t.id !== id));
            continue;
          }
          if (err?.code === 'TRYON_NOT_CONFIGURED') {
            stopPolling(err.message || 'Previews are not set up on this server yet.');
            return;
          }
          sawFailure = true;
          const count = (failures.get(id) || 0) + 1;
          failures.set(id, count);
          delay = Math.max(
            delay,
            Math.min(POLL_INTERVAL_MS * 2 ** Math.min(count - 1, 3), MAX_POLL_DELAY_MS)
          );
        } finally {
          if (currentController === controller) currentController = null;
        }
      }

      if (cancelled) return;
      if (sawFailure) consecutiveFailures += 1;
      else if (sawResponse) consecutiveFailures = 0;
      if (consecutiveFailures >= MAX_POLL_FAILURES) {
        stopPolling('We stopped checking this preview. It is still saved — use Refresh to check it later.');
        return;
      }
      if (sawFailure) setPollNotice('Connection is slow — still checking your preview…');
      else if (sawResponse) setPollNotice('');
      timer = setTimeout(pollPending, delay);
    }

    timer = setTimeout(pollPending, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (currentController) currentController.abort();
    };
  }, [pendingKey, pollBlocked]);

  // React to the active preview finishing (or disappearing).
  useEffect(() => {
    if (!activeId) return;
    const row = tryons.find((t) => t.id === activeId);
    if (!row) {
      setActiveId(null);
      setStage('idle');
      setFormError('This preview is no longer available. Please try again.');
      return;
    }
    if (row.status === 'pending') return;

    setActiveId(null);
    setStage('idle');

    if (row.status === 'failed') {
      setFormError(row.errorMessage || 'The preview could not be created. Please try again.');
      return;
    }
    if (row.status === 'success') {
      setSuccessNote(
        row.durationMs != null
          ? `Preview ready in ${formatDuration(row.durationMs)} — saved below.`
          : 'Preview ready — saved below.'
      );
      setFormError('');
      setPhotoError('');
      setTitle('');
      setConsent(false);
      setPerson(null);
      setGarment(null);
    }
  }, [activeId, tryons]);

  async function handlePhotoChange(kind, file) {
    if (!file || busy) return;
    const seq = (prepSeqRef.current[kind] || 0) + 1;
    prepSeqRef.current[kind] = seq;
    setPhotoError('');
    setFormError('');
    setSuccessNote('');
    setPreparing((prev) => ({ ...prev, [kind]: true }));
    try {
      const prepared = await prepareImageFile(file);
      if (!mountedRef.current || prepSeqRef.current[kind] !== seq) return;
      const previewUrl = URL.createObjectURL(prepared.blob);
      const next = { ...prepared, previewUrl };
      if (kind === 'person') setPerson(next);
      else setGarment(next);
    } catch (err) {
      if (!mountedRef.current || prepSeqRef.current[kind] !== seq) return;
      setPhotoError(err?.message || 'We couldn’t prepare that photo. Try another one.');
    } finally {
      if (mountedRef.current && prepSeqRef.current[kind] === seq) {
        setPreparing((prev) => ({ ...prev, [kind]: false }));
      }
    }
  }

  function handleFilePicked(kind, event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    handlePhotoChange(kind, file);
  }

  async function handleGenerate(event) {
    event.preventDefault();
    if (busy) return;
    setFormError('');
    setSuccessNote('');

    if (preparing.person || preparing.garment) {
      setFormError('Hold on — we’re still preparing your photos.');
      return;
    }
    if (!person || !garment) {
      setFormError('Add both a person photo and a garment photo before generating a preview.');
      return;
    }
    const cleanTitle = title.trim().replace(/\s+/g, ' ');
    if (!cleanTitle) {
      setFormError('Add a garment name so you can recognise this preview later.');
      return;
    }
    if (cleanTitle.length > MAX_TITLE_LENGTH) {
      setFormError('Keep the garment name to 120 characters or fewer.');
      return;
    }
    if (!consent) {
      setFormError('Confirm the person in the photo is an adult who agreed to this AI preview.');
      return;
    }

    setTitle(cleanTitle);
    setPollError('');
    setPollNotice('');
    setPollBlocked(false);
    setActiveId(null);
    startedAtRef.current = Date.now();
    setNowMs(startedAtRef.current);
    setStage('uploading');

    try {
      // Two separate upload requests, one for each photo.
      const [personUpload, garmentUpload] = await Promise.all([
        uploadPhoto('person', person.blob, clientId),
        uploadPhoto('garment', garment.blob, clientId),
      ]);
      if (!personUpload?.imageId || !garmentUpload?.imageId) {
        throw new ApiClientError('The photo upload returned an unexpected response. Please try again.');
      }
      if (!mountedRef.current) return;
      setStage('starting');

      const data = await apiRequest(API_BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId,
          title: cleanTitle,
          personImageId: personUpload.imageId,
          garmentImageId: garmentUpload.imageId,
          consent: true,
        }),
      });
      if (!mountedRef.current) return;

      const created = data?.tryon;
      if (!created?.id) {
        throw new ApiClientError('The preview service returned an unexpected response. Please try again.');
      }
      if (typeof data.mock === 'boolean') setMockMode(data.mock);
      setTryons((prev) => [created, ...prev.filter((t) => t.id !== created.id)]);
      setActiveId(created.id);
      setStage('polling');
    } catch (err) {
      if (!mountedRef.current) return;
      setStage('idle');
      setActiveId(null);
      setFormError(err?.message || 'Could not start the preview. Please try again.');
      // A rejected Clothsy create can leave a failed row behind; pick it up.
      loadTryons('background');
    }
  }

  async function handleRefresh() {
    setPollBlocked(false);
    setPollError('');
    setPollNotice('');
    await loadTryons('refresh');
  }

  function handleRetryPolling() {
    setPollError('');
    setPollNotice('');
    setPollBlocked(false);
    loadTryons('background');
  }

  const progressTitle = stage === 'uploading'
    ? 'Uploading photos'
    : stage === 'starting'
      ? 'Starting AI try-on'
      : 'Creating your preview';
  const progressSubtitle = stage === 'uploading'
    ? 'Sending the person and garment photos.'
    : stage === 'starting'
      ? 'Clothsy AI is setting up the try-on.'
      : 'Clothsy AI is fitting the garment. This can take a moment.';
  const galleryLoading = loadingList && tryons.length === 0;

  return (
    <section className="tryon-section" aria-labelledby="tryon-heading">
      <div className="tape-divider" />

      <div className="tryon-head">
        <div>
          <div className="tryon-eyebrow">
            <SparkIcon />
            Virtual try-on
          </div>
          <h2 id="tryon-heading" className="tryon-title">Preview before you sew</h2>
        </div>
        {mockMode && <span className="tryon-badge tryon-badge-mock">Mock mode</span>}
      </div>
      <p className="tryon-lead">
        See how a garment might look on {clientName} before you cut fabric. Add a clear full-length photo and the piece you want to preview.
      </p>
      {mockMode && (
        <div className="tryon-mock-note" role="note">
          Mock mode is on: previews use placeholder images and skip real AI processing.
        </div>
      )}

      <form className="card tryon-form" onSubmit={handleGenerate} noValidate aria-busy={busy}>
        <div className="tryon-photo-grid">
          {['person', 'garment'].map((kind) => {
            const config = PHOTO_FIELDS[kind];
            const photo = kind === 'person' ? person : garment;
            const isPreparing = preparing[kind];
            const inputRef = kind === 'person' ? personInputRef : garmentInputRef;
            const disabled = busy || isPreparing;

            return (
              <div className="tryon-photo-field" key={kind}>
                <div className="tryon-field-head">
                  <span className="tryon-field-label">{config.label}</span>
                  <span className={`tryon-field-status ${photo ? 'is-ready' : ''}`}>
                    {isPreparing ? 'Preparing…' : photo ? 'Ready' : 'Required'}
                  </span>
                </div>
                <input
                  ref={inputRef}
                  className="tryon-file-input"
                  type="file"
                  accept={PHOTO_ACCEPT}
                  tabIndex={-1}
                  aria-hidden="true"
                  disabled={disabled}
                  onChange={(event) => handleFilePicked(kind, event)}
                />
                <button
                  type="button"
                  className={`tryon-photo-tile ${photo ? 'has-photo' : ''}`}
                  data-kind={kind}
                  disabled={disabled}
                  onClick={() => inputRef.current?.click()}
                  aria-label={
                    photo
                      ? `Replace ${config.label.toLowerCase()} (${photo.originalName})`
                      : `Add ${config.label.toLowerCase()}. ${config.hint}.`
                  }
                >
                  {photo ? (
                    <>
                      <img
                        className="tryon-photo-preview"
                        src={photo.previewUrl}
                        alt={`Selected ${config.label.toLowerCase()}`}
                      />
                      <span className="tryon-photo-replace" aria-hidden="true">Replace photo</span>
                      {isPreparing && (
                        <span className="tryon-photo-loading" aria-hidden="true">
                          <span className="tryon-spinner" />
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="tryon-photo-empty">
                      <span className="tryon-add-icon" aria-hidden="true">
                        {isPreparing ? <span className="tryon-spinner" /> : <PlusIcon />}
                      </span>
                      <span className="tryon-tile-title">{isPreparing ? 'Preparing…' : config.title}</span>
                      <span className="tryon-tile-hint">{config.hint}</span>
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>

        {photoError && (
          <div className="inline-error tryon-photo-error" role="alert">
            {photoError}
          </div>
        )}

        <div className="form-group tryon-title-field">
          <div className="tryon-field-head tryon-title-head">
            <label className="input-label tryon-label" htmlFor="tryon-garment-title">
              Garment name <span aria-hidden="true">*</span>
            </label>
            {title.length > 0 && (
              <span className="tryon-char-count" aria-hidden="true">
                {title.length}/{MAX_TITLE_LENGTH}
              </span>
            )}
          </div>
          <input
            id="tryon-garment-title"
            className="input"
            type="text"
            maxLength={MAX_TITLE_LENGTH}
            placeholder="e.g. Navy linen blazer"
            value={title}
            onChange={(event) => {
              setTitle(event.target.value);
              setFormError('');
              setSuccessNote('');
            }}
            disabled={busy}
            autoComplete="off"
            enterKeyHint="done"
          />
        </div>

        <label className="tryon-consent">
          <input
            type="checkbox"
            checked={consent}
            onChange={(event) => {
              setConsent(event.target.checked);
              setFormError('');
            }}
            disabled={busy}
          />
          <span>I confirm the person in the photo is an adult who agreed to this AI preview.</span>
        </label>

        <p className="tryon-privacy">
          Photos are sent to Clothsy AI to create the preview and may be kept by Clothsy for up to 35 days. Input photos aren’t saved in Measure Track.
        </p>

        {formError && (
          <div className="inline-error tryon-form-error" role="alert">
            {formError}
          </div>
        )}

        <button
          type="submit"
          className="btn btn-primary btn-full tryon-submit"
          disabled={busy || preparing.person || preparing.garment}
        >
          {busy ? (
            <>
              <span className="tryon-spinner tryon-spinner-light" aria-hidden="true" />
              Generating preview…
            </>
          ) : preparing.person || preparing.garment ? (
            'Preparing photos…'
          ) : (
            <>
              <SparkIcon />
              Generate preview
            </>
          )}
        </button>
      </form>

      {successNote && (
        <div className="tryon-success" role="status">
          {successNote}
        </div>
      )}

      {showProgress && (
        <div className="card tryon-progress" aria-busy="true">
          <div className="tryon-progress-head">
            <span className="tryon-spinner tryon-spinner-lg" aria-hidden="true" />
            <div className="tryon-progress-copy">
              <div className="tryon-progress-title" role="status" aria-live="polite">
                {progressTitle}
              </div>
              <div className="tryon-progress-sub">{progressSubtitle}</div>
            </div>
            <div className="tryon-timer font-mono" aria-label={`Elapsed time ${formatClock(elapsedMs)}`}>
              {formatClock(elapsedMs)}
            </div>
          </div>
          <ol className="tryon-steps" aria-label="Preview progress">
            {PROGRESS_STEPS.map((label, index) => {
              const state = index < stageIndex ? 'done' : index === stageIndex ? 'active' : 'todo';
              return (
                <li
                  key={label}
                  className={`tryon-step tryon-step-${state}`}
                  aria-current={state === 'active' ? 'step' : undefined}
                >
                  <span className="tryon-step-mark" aria-hidden="true">
                    {state === 'done' ? <CheckIcon /> : index + 1}
                  </span>
                  <span className="tryon-step-label">{label}</span>
                  <span className="tryon-sr-only">
                    {state === 'done' ? ' (done)' : state === 'active' ? ' (in progress)' : ' (waiting)'}
                  </span>
                </li>
              );
            })}
          </ol>
          {stage === 'polling' && (
            <p className="tryon-progress-note">
              This can take a moment. You can leave this page — pending previews resume when you come back.
            </p>
          )}
        </div>
      )}

      <section className="tryon-history" aria-labelledby="tryon-history-heading">
        <div className="tryon-history-head">
          <h3 id="tryon-history-heading" className="tryon-history-title">Saved previews</h3>
          <button
            type="button"
            className="tryon-refresh"
            onClick={handleRefresh}
            disabled={loadingList || refreshing}
          >
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {listError && (
          <div className="inline-error tryon-banner" role="alert">
            <span>{listError}</span>
            <button type="button" className="tryon-link-btn" onClick={handleRefresh} disabled={refreshing}>
              Retry
            </button>
          </div>
        )}
        {pollError && (
          <div className="inline-error tryon-banner" role="alert">
            <span>{pollError}</span>
            <button type="button" className="tryon-link-btn" onClick={handleRetryPolling}>
              Try again
            </button>
          </div>
        )}
        {pollNotice && !pollError && (
          <div className="tryon-notice" role="status">{pollNotice}</div>
        )}

        {galleryLoading ? (
          <div className="tryon-history-skeleton">
            <div className="skeleton" style={{ height: 220 }} />
          </div>
        ) : (
          <>
            {visibleTryons.length > 0 && (
              <div className="tryon-history-list">
                {visibleTryons.map((row) => {
                  if (row.status === 'pending') {
                    const createdMs = new Date(row.createdAt).getTime();
                    const rowElapsed = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;
                    return (
                      <article
                        key={row.id}
                        className="card tryon-pending-card"
                        aria-label={`Preview in progress: ${row.title}`}
                      >
                        <span className="tryon-spinner tryon-spinner-lg" aria-hidden="true" />
                        <div className="tryon-pending-copy">
                          <div className="tryon-pending-title">{row.title}</div>
                          <div className="tryon-pending-meta">
                            Resuming preview… <span className="font-mono">{formatClock(rowElapsed)}</span>
                          </div>
                        </div>
                        {row.mock && <span className="tryon-badge tryon-badge-mock">Mock</span>}
                      </article>
                    );
                  }

                  if (row.status === 'failed') {
                    return (
                      <article key={row.id} className="tryon-failed-card">
                        <span className="tryon-failed-mark" aria-hidden="true">!</span>
                        <div className="tryon-failed-copy">
                          <div className="tryon-failed-head">
                            <span className="tryon-failed-title">{row.title}</span>
                            {row.mock && <span className="tryon-badge tryon-badge-mock">Mock</span>}
                          </div>
                          <p className="tryon-failed-msg">
                            {row.errorMessage || 'The preview could not be generated. Please try again.'}
                          </p>
                          <div className="tryon-failed-meta">
                            Failed · {formatWhen(row.updatedAt || row.createdAt)}
                          </div>
                        </div>
                      </article>
                    );
                  }

                  if (row.status !== 'success') return null;

                  const resultAlt = row.mock
                    ? `Mock try-on placeholder for ${clientName} wearing ${row.title} — not a real AI-generated preview`
                    : `AI-generated try-on preview of ${clientName} wearing ${row.title}`;

                  return (
                    <article key={row.id} className="tryon-result-card">
                      <div className="tryon-result-media">
                        {row.resultUrl ? (
                          <img src={row.resultUrl} alt={resultAlt} loading="lazy" />
                        ) : (
                          <div className="tryon-result-missing">
                            <span>The preview is saved, but its image link couldn’t be loaded.</span>
                            <button
                              type="button"
                              className="tryon-link-btn"
                              onClick={handleRefresh}
                              disabled={refreshing}
                            >
                              Refresh
                            </button>
                          </div>
                        )}
                        <div className="tryon-result-chips">
                          <span className={`tryon-chip ${row.mock ? 'tryon-chip-mock' : 'tryon-chip-ai'}`}>
                            {row.mock ? 'Mock preview' : 'AI-generated preview'}
                          </span>
                        </div>
                      </div>
                      <div className="tryon-result-body">
                        <div className="tryon-result-top">
                          <div className="tryon-result-title">{row.title}</div>
                          {typeof row.durationMs === 'number' && (
                            <span className="tryon-result-duration font-mono" title="Try-on time">
                              {formatDuration(row.durationMs)}
                            </span>
                          )}
                        </div>
                        <div className="tryon-result-meta">
                          <span>
                            {formatWhen(row.createdAt)}
                            {row.mock ? ' · Mock' : ''}
                          </span>
                          {row.resultUrl && (
                            <a
                              className="tryon-open-link"
                              href={row.resultUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              Open image ↗
                            </a>
                          )}
                        </div>
                        <p className="tryon-result-disclaimer">Fit, colour and drape may differ.</p>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {!galleryLoading && !listError && visibleTryons.length === 0 && (
              <div className="tryon-empty">
                <span className="tryon-empty-icon" aria-hidden="true"><SparkIcon /></span>
                <p>No saved previews yet. Finished AI try-ons for {clientName} will appear here.</p>
              </div>
            )}
          </>
        )}
      </section>
    </section>
  );
}
