'use client';

import { useEffect, useRef, useState } from 'react';

import { messageFor, request } from '../../../lib/api';
import {
  isoFromLocalDateTime,
  localDateTimeValue,
  maximumScheduleValue,
  minimumScheduleValue,
} from '../../../lib/datetime';
import type { Campaign } from '../../../lib/org-api';
import { formatDuration, SavedAudioPlayer } from '../audio/audio-player';
import styles from './campaign-wizard.module.css';

export interface CampaignGroup {
  readonly id: string;
  readonly name: string;
  readonly memberCount?: number;
}
export interface CampaignAudioAsset {
  readonly id: string;
  readonly name: string;
  readonly durationMs?: number | null;
}

type PriceInfo =
  | {
      readonly status: 'estimated';
      readonly currency: string;
      readonly charges: readonly { readonly label: string; readonly amountMinor: string }[];
      readonly totalMinor: string;
      readonly shortfallMinor: string;
      readonly spendingCapMinor: string;
      readonly exceedsSpendingCap: boolean;
    }
  | { readonly status: 'unavailable' };

type WalletInfo = {
  readonly currency: string;
  readonly amountMinor: string;
} | null;

const steps = ['Details', 'Message', 'Audience', 'Schedule', 'Review'] as const;

/**
 * Draft editor.
 *
 * It prepares a record only. It cannot launch, schedule execution or place a
 * call, and it never asks a provider to do anything. The audience and audio
 * lists are supplied by the workspace so a draft can be prepared without a
 * request per row.
 *
 * Times are converted in exactly one place (`lib/datetime`). Submitting the raw
 * `datetime-local` value would send an instant with no offset, and reading a
 * stored instant with `toISOString()` would show UTC in a control the operator
 * reads as local time.
 */
export function CampaignBuilder({
  organizationId,
  campaign,
  groups,
  assets,
  onSaved,
  onCancel,
  onRefreshResources,
}: {
  readonly organizationId: string;
  readonly campaign: Campaign | null;
  readonly groups: readonly CampaignGroup[];
  readonly assets: readonly CampaignAudioAsset[];
  readonly onSaved: (campaign: Campaign) => void;
  readonly onCancel: () => void;
  readonly onRefreshResources?: () => Promise<void>;
}): React.JSX.Element {
  const [name, setName] = useState(campaign?.name ?? '');
  const [audioAssetId, setAudioAssetId] = useState(campaign?.audioAssetId ?? '');
  const [audienceGroupIds, setAudienceGroupIds] = useState<string[]>([
    ...(campaign?.audienceGroupIds ?? []),
  ]);
  const [scheduledAt, setScheduledAt] = useState(localDateTimeValue(campaign?.scheduledAt));
  const [retryMaxAttempts, setRetryMaxAttempts] = useState(campaign?.retryMaxAttempts ?? 1);
  const [retryDelayMinutes, setRetryDelayMinutes] = useState(campaign?.retryDelayMinutes ?? 60);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(0);
  const [refreshingResources, setRefreshingResources] = useState(false);
  const [priceInfo, setPriceInfo] = useState<PriceInfo | null>(null);
  const [walletInfo, setWalletInfo] = useState<WalletInfo>(null);
  const [pricingBusy, setPricingBusy] = useState(false);

  /** Clear any stale estimate the moment a pricing-relevant input changes. */
  const clearPrice = () => setPriceInfo(null);
  const wizard = useRef<HTMLElement>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const shouldFocusStep = useRef(false);
  const pricingRequestId = useRef(0);
  const priorOrganizationId = useRef(organizationId);
  const organizationQuery = encodeURIComponent(organizationId);
  const audioLibraryHref = `/app/audio?organization=${organizationQuery}`;
  const contactsHref = `/app/contacts?organization=${organizationQuery}`;
  const contactGroupsHref = `/app/contact-groups?organization=${organizationQuery}`;
  const base = `/organizations/${organizationQuery}/campaigns`;
  const initialSchedule = localDateTimeValue(campaign?.scheduledAt);

  useEffect(() => {
    if (!shouldFocusStep.current) return;
    wizard.current?.scrollIntoView?.({ block: 'start' });
    heading.current?.focus({ preventScroll: true });
  }, [step]);

  // Wallet balance is only needed once a campaign exists to price; do not fetch
  // it on an empty mount (the "no requests without a campaign" test).
  useEffect(() => {
    if (!campaign) return;
    let active = true;
    void (async () => {
      try {
        const wallet = await request<{ readonly currency: string; readonly amountMinor: string }>(
          `/organizations/${organizationQuery}/wallet`,
        );
        if (active) setWalletInfo(wallet);
      } catch {
        if (active) setWalletInfo(null);
      }
    })();
    return () => {
      active = false;
    };
  }, [organizationQuery, campaign]);

  // A different organization means a different tariff, wallet and spending cap:
  // never let an estimate computed for one organization surface under another.
  useEffect(() => {
    if (priorOrganizationId.current !== organizationId) {
      priorOrganizationId.current = organizationId;
      setPriceInfo(null);
    }
  }, [organizationId]);

  function goToStep(next: number): void {
    shouldFocusStep.current = true;
    setStep(next);
  }

  function validateDetails(): boolean {
    if (name.trim() && name.trim().length <= 200) return true;
    setError('Enter a campaign name of up to 200 characters.');
    goToStep(0);
    return false;
  }

  function validateSchedule(): boolean {
    const schedule = isoFromLocalDateTime(scheduledAt);
    if (
      (scheduledAt !== initialSchedule &&
        scheduledAt &&
        (!schedule ||
          scheduledAt < minimumScheduleValue() ||
          scheduledAt > maximumScheduleValue())) ||
      !Number.isInteger(retryMaxAttempts) ||
      retryMaxAttempts < 1 ||
      retryMaxAttempts > 5 ||
      !Number.isInteger(retryDelayMinutes) ||
      retryDelayMinutes < 5 ||
      retryDelayMinutes > 1440
    ) {
      setError(
        'Choose a schedule 5 minutes to 365 days ahead, 1–5 attempts, and a retry delay of 5–1,440 minutes.',
      );
      goToStep(3);
      return false;
    }
    return true;
  }

  async function calculatePricing(): Promise<void> {
    if (!name.trim() || audienceGroupIds.length === 0 || !audioAssetId) {
      setError('Complete details, audience, and audio before estimating cost.');
      goToStep(0);
      return;
    }
    const requestId = ++pricingRequestId.current;
    setPricingBusy(true);
    setError('');
    try {
      // Save the draft first so preflight can run against a persisted campaign.
      const body = {
        name: name.trim(),
        audioAssetId: audioAssetId || null,
        audienceGroupIds,
        ...(!campaign || scheduledAt !== initialSchedule
          ? { scheduledAt: isoFromLocalDateTime(scheduledAt) }
          : {}),
        retryMaxAttempts,
        retryDelayMinutes,
      };
      const saved = await request<Campaign>(
        campaign ? `${base}/${encodeURIComponent(campaign.id)}` : base,
        { method: campaign ? 'PATCH' : 'POST', body },
      );
      if (requestId !== pricingRequestId.current) return;
      const result = await request<{ pricing?: PriceInfo }>(
        `${base}/${encodeURIComponent(saved.id)}/preflight`,
        {
          method: 'POST',
          body: {},
        },
      );
      if (requestId !== pricingRequestId.current) return;
      // The preflight endpoint returns an envelope whose pricing sits under
      // `pricing`; the editor renders that inner value, not the envelope.
      setPriceInfo(result.pricing ?? { status: 'unavailable' });
    } catch (cause) {
      if (requestId !== pricingRequestId.current) return;
      setPriceInfo({ status: 'unavailable' });
      setError(messageFor(cause));
    } finally {
      if (requestId === pricingRequestId.current) setPricingBusy(false);
    }
  }

  async function refreshResources(): Promise<void> {
    if (!onRefreshResources) return;
    setRefreshingResources(true);
    setError('');
    try {
      await onRefreshResources();
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setRefreshingResources(false);
    }
  }

  async function save(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !validateDetails() || !validateSchedule()) return;
    setBusy(true);
    setError('');
    try {
      const body = {
        name: name.trim(),
        audioAssetId: audioAssetId || null,
        audienceGroupIds,
        ...(!campaign || scheduledAt !== initialSchedule
          ? { scheduledAt: isoFromLocalDateTime(scheduledAt) }
          : {}),
        retryMaxAttempts,
        retryDelayMinutes,
      };
      const saved = await request<Campaign>(
        campaign ? `${base}/${encodeURIComponent(campaign.id)}` : base,
        { method: campaign ? 'PATCH' : 'POST', body },
      );
      onSaved(saved);
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setBusy(false);
    }
  }

  const selectedAudio = assets.find((asset) => asset.id === audioAssetId);
  const selectedGroups = groups.filter((group) => audienceGroupIds.includes(group.id));

  return (
    <section
      className={`campaign-builder ${styles.wizard}`}
      aria-labelledby="campaign-builder-heading"
      ref={wizard}
    >
      <header className="campaign-builder__header">
        <div>
          <h2 id="campaign-builder-heading">
            {campaign ? 'Edit campaign draft' : 'Build a campaign draft'}
          </h2>
          <p>
            Set up the message and audience, then save the draft and review its readiness. This
            workspace prepares a record; it does not place calls.
          </p>
        </div>
        <button
          className="campaign-builder__cancel"
          type="button"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
      </header>

      {error && (
        <p className="campaign-builder__alert campaign-builder__alert--error" role="alert">
          {error}
        </p>
      )}

      <p ref={heading} tabIndex={-1} className={styles.step} aria-live="polite">
        Step {step + 1} of {steps.length} · {steps[step]}
      </p>
      <form className="campaign-builder__form" onSubmit={save} noValidate>
        <section
          hidden={step !== 0}
          className="campaign-builder__section"
          aria-labelledby="campaign-details-heading"
        >
          <div className="campaign-builder__section-heading">
            <div>
              <h3 id="campaign-details-heading">Campaign details</h3>
              <p>Give this draft a clear name so your team can find it later.</p>
            </div>
          </div>
          <div className="campaign-builder__grid">
            <div className="campaign-builder__field campaign-builder__field--wide">
              <label htmlFor="campaign-name">Campaign name</label>
              <input
                id="campaign-name"
                required
                maxLength={200}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  clearPrice();
                }}
                placeholder="For example, October member follow-up"
                aria-describedby="campaign-name-hint"
                disabled={busy}
              />
              <span className="campaign-builder__hint" id="campaign-name-hint">
                Up to 200 characters.
              </span>
            </div>
          </div>
        </section>

        <section
          hidden={step !== 1}
          className="campaign-builder__section"
          aria-labelledby="campaign-audio-heading"
        >
          <div className="campaign-builder__section-heading">
            <div>
              <h3 id="campaign-audio-heading">Message audio</h3>
              <p>Choose a recorded or generated audio asset for this campaign.</p>
            </div>
          </div>
          <div className="campaign-builder__grid">
            <div className="campaign-builder__field campaign-builder__field--wide">
              <label htmlFor="campaign-audio">Message audio</label>
              <select
                id="campaign-audio"
                value={audioAssetId}
                onChange={(event) => {
                  setAudioAssetId(event.target.value);
                  clearPrice();
                }}
                aria-describedby="campaign-audio-hint"
                disabled={busy}
              >
                <option value="">Select an audio asset</option>
                {assets.map((asset) => (
                  <option key={asset.id} value={asset.id}>
                    {asset.name}
                  </option>
                ))}
              </select>
              <span className="campaign-builder__hint" id="campaign-audio-hint">
                Audio is attached to the draft only. No call is placed.
              </span>
              <p className="campaign-builder__hint">
                Record or generate a message in the{' '}
                <a href={audioLibraryHref} target="_blank" rel="noopener noreferrer">
                  Audio Library (opens in a new tab)
                </a>
                . Return here and refresh the selection after adding audio.
              </p>
              {selectedAudio && step === 1 && (
                <SavedAudioPlayer
                  key={selectedAudio.id}
                  organizationId={organizationId}
                  assetId={selectedAudio.id}
                  name={selectedAudio.name}
                  durationMs={selectedAudio.durationMs}
                />
              )}
              {assets.length === 0 && (
                <p className="campaign-builder__empty" role="status">
                  <strong>No audio assets yet</strong>
                  <span>
                    Audio storage and text to speech are not configured in every environment. Add or
                    record audio in the Audio library before selecting it here.
                  </span>
                </p>
              )}
            </div>
          </div>
        </section>

        <section
          hidden={step !== 2}
          className="campaign-builder__section"
          aria-labelledby="campaign-audience-heading"
        >
          <div className="campaign-builder__section-heading">
            <div>
              <h3 id="campaign-audience-heading">Target audience</h3>
              <p>
                Select one or more contact groups. Eligibility, consent and suppression are checked
                during preflight, not assumed here.
              </p>
              <p className="campaign-builder__hint">
                Open{' '}
                <a href={contactGroupsHref} target="_blank" rel="noopener noreferrer">
                  Contact Groups
                </a>{' '}
                or{' '}
                <a href={contactsHref} target="_blank" rel="noopener noreferrer">
                  Contacts and CSV import
                </a>{' '}
                in a new tab. Record consent in Contacts before running preflight.
              </p>
            </div>
          </div>
          <fieldset className="campaign-builder__choice-group">
            <legend>Contact groups</legend>
            {groups.length === 0 ? (
              <p className="campaign-builder__empty" role="status">
                <strong>No contact groups available</strong>
                <span>Create a group in Contacts to use it as a campaign audience.</span>
              </p>
            ) : (
              <div className="campaign-builder__group-list">
                {groups.map((group) => (
                  <label className="campaign-builder__group-option" key={group.id}>
                    <input
                      type="checkbox"
                      checked={audienceGroupIds.includes(group.id)}
                      disabled={busy}
                      onChange={(event) => {
                        setAudienceGroupIds((ids) =>
                          event.target.checked
                            ? [...ids, group.id]
                            : ids.filter((id) => id !== group.id),
                        );
                        clearPrice();
                      }}
                    />
                    <span>{group.name}</span>
                    {group.memberCount !== undefined && <small>{group.memberCount} contacts</small>}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
        </section>

        <section
          hidden={step !== 3}
          className="campaign-builder__section"
          aria-labelledby="campaign-schedule-heading"
        >
          <div className="campaign-builder__section-heading">
            <div>
              <h3 id="campaign-schedule-heading">Schedule &amp; retry settings</h3>
              <p>These settings are saved to the draft. Scheduling does not start execution.</p>
            </div>
          </div>
          <div className="campaign-builder__grid">
            <div className="campaign-builder__field">
              <label htmlFor="campaign-scheduled-at">Scheduled date and time</label>
              <input
                id="campaign-scheduled-at"
                type="datetime-local"
                value={scheduledAt}
                min={minimumScheduleValue()}
                max={maximumScheduleValue()}
                onChange={(event) => {
                  setScheduledAt(event.target.value);
                  clearPrice();
                }}
                aria-describedby="campaign-scheduled-hint"
                disabled={busy}
              />
              <span className="campaign-builder__hint" id="campaign-scheduled-hint">
                Your time zone is {Intl.DateTimeFormat().resolvedOptions().timeZone}. Choose a time
                at least 5 minutes ahead and within one year, or leave blank.
              </span>
            </div>
            <div className="campaign-builder__field">
              <label htmlFor="campaign-retry-attempts">Maximum attempts</label>
              <input
                id="campaign-retry-attempts"
                type="number"
                min={1}
                max={5}
                value={retryMaxAttempts}
                onChange={(event) => {
                  setRetryMaxAttempts(Number(event.target.value));
                  clearPrice();
                }}
                aria-describedby="campaign-retry-attempts-hint"
                disabled={busy}
              />
              <span className="campaign-builder__hint" id="campaign-retry-attempts-hint">
                Includes the first attempt. Allowed range: 1 to 5.
              </span>
            </div>
            <div className="campaign-builder__field">
              <label htmlFor="campaign-retry-delay">Retry delay</label>
              <div className="campaign-builder__input-unit">
                <input
                  id="campaign-retry-delay"
                  type="number"
                  min={5}
                  max={1440}
                  value={retryDelayMinutes}
                  onChange={(event) => {
                    setRetryDelayMinutes(Number(event.target.value));
                    clearPrice();
                  }}
                  aria-describedby="campaign-retry-delay-hint"
                  disabled={busy}
                />
                <span>minutes</span>
              </div>
              <span className="campaign-builder__hint" id="campaign-retry-delay-hint">
                Allowed range: 5 to 1,440 minutes.
              </span>
            </div>
          </div>
        </section>

        <section
          hidden={step !== 4}
          className="campaign-builder__section"
          aria-labelledby="campaign-review-heading"
        >
          <div className="campaign-builder__section-heading">
            <div>
              <h3 id="campaign-review-heading">Review before saving</h3>
              <p>Check the selections below. Saving stores a draft record only.</p>
            </div>
          </div>
          <dl className="campaign-builder__review">
            <div>
              <dt>Campaign</dt>
              <dd>{name.trim() || 'Name not set'}</dd>
            </div>
            <div>
              <dt>Message audio</dt>
              <dd>
                {selectedAudio?.name ?? 'No audio selected'}
                {selectedAudio?.durationMs != null &&
                  ` · ${formatDuration(selectedAudio.durationMs)}`}
              </dd>
            </div>
            <div>
              <dt>Audience</dt>
              <dd>
                {selectedGroups.length > 0
                  ? selectedGroups.map((group) => group.name).join(', ')
                  : 'No contact groups selected'}
              </dd>
            </div>
            <div>
              <dt>Schedule</dt>
              <dd>
                {scheduledAt
                  ? new Intl.DateTimeFormat(undefined, {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    }).format(new Date(scheduledAt))
                  : 'Not scheduled'}
              </dd>
            </div>
            <div>
              <dt>Retry policy</dt>
              <dd>
                {retryMaxAttempts} {retryMaxAttempts === 1 ? 'attempt' : 'attempts'},{' '}
                {retryDelayMinutes} minute delay
              </dd>
            </div>
            <div>
              <dt>Wallet balance</dt>
              <dd>
                {walletInfo === null
                  ? '—'
                  : `${walletInfo.currency} ${walletInfo.amountMinor} minor units`}
              </dd>
            </div>
            <div>
              <dt>Estimated cost</dt>
              <dd>
                {priceInfo?.status === 'estimated' ? (
                  <>
                    {priceInfo.charges.map((charge, i) => (
                      <div key={i}>
                        {charge.label}: {charge.amountMinor} {priceInfo.currency} minor units
                      </div>
                    ))}
                    <strong>
                      Total: {priceInfo.totalMinor} {priceInfo.currency} minor units
                    </strong>
                    {priceInfo.shortfallMinor !== '0' && (
                      <span>
                        {' '}
                        · Shortfall: {priceInfo.shortfallMinor} {priceInfo.currency} minor units
                      </span>
                    )}
                    {priceInfo.exceedsSpendingCap && (
                      <span
                        className="campaign-builder__hint"
                        style={{ color: 'var(--danger-color, #c00)' }}
                      >
                        Exceeds spending cap
                      </span>
                    )}
                  </>
                ) : priceInfo?.status === 'unavailable' ? (
                  <span>Pricing unavailable — no approved tariff for this organization.</span>
                ) : (
                  <button type="button" disabled={pricingBusy} onClick={calculatePricing}>
                    {pricingBusy ? 'Calculating…' : 'Calculate estimated cost'}
                  </button>
                )}
              </dd>
            </div>
          </dl>

          {priceInfo?.status === 'estimated' && priceInfo.exceedsSpendingCap && (
            <p
              className="campaign-builder__safety-note"
              style={{ color: 'var(--danger-color, #c00)' }}
            >
              The estimated cost exceeds the organization spending cap. Activation will be blocked
              until the cap is raised or the campaign is reduced in scope.
            </p>
          )}

          <p className="campaign-builder__safety-note">
            Saving never places a call, snapshots recipients, or starts a provider. Preflight is a
            current estimate of consented, unsuppressed contacts.
          </p>
        </section>
        <div className={styles.actions}>
          {step > 0 && (
            <button
              className="button-secondary"
              type="button"
              disabled={busy}
              onClick={() => {
                setError('');
                goToStep(step - 1);
              }}
            >
              Back
            </button>
          )}
          {(step === 1 || step === 2) && onRefreshResources && (
            <button
              className="button-secondary"
              type="button"
              disabled={busy || refreshingResources}
              onClick={() => void refreshResources()}
            >
              {refreshingResources ? 'Refreshing…' : 'Refresh choices'}
            </button>
          )}
          {step === steps.length - 1 && priceInfo?.status !== 'estimated' && (
            <button
              className="button-secondary"
              type="button"
              disabled={pricingBusy}
              onClick={calculatePricing}
            >
              {pricingBusy ? 'Calculating…' : 'Calculate estimated cost'}
            </button>
          )}
          <button
            className={step === steps.length - 1 ? 'button-primary' : 'button-secondary'}
            type="submit"
            disabled={busy}
          >
            {busy ? 'Saving…' : campaign ? 'Save changes' : 'Save draft'}
          </button>
          {step < steps.length - 1 && (
            <button
              className="button-primary"
              type="button"
              disabled={busy}
              onClick={() => {
                setError('');
                if ((step === 0 && !validateDetails()) || (step === 3 && !validateSchedule()))
                  return;
                goToStep(step + 1);
              }}
            >
              Continue
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
