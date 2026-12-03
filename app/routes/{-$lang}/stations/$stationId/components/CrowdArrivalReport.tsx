import { type FormEvent, useEffect, useId, useState } from 'react';
import { FormattedMessage, useIntl } from 'react-intl';
import {
  type ArrivalBranchScope,
  CROWD_ARRIVAL_COOLDOWN_SECONDS,
  CROWD_ARRIVAL_MAX_MINUTES,
  type CrowdArrivalSubmission,
  type RecentCrowdArrival as RecentReport,
} from '~/util/crowdArrivalReportContract';

const SUBMISSION_TIMEOUT_MS = 10_000;

type RecentCrowdArrivalProps = { report: RecentReport };

export function RecentCrowdArrival({ report }: RecentCrowdArrivalProps) {
  const intl = useIntl();
  return (
    <p className="mt-2 rounded-md bg-gray-50 px-2.5 py-1.5 text-gray-700 text-xs dark:bg-gray-900/40 dark:text-gray-200">
      <FormattedMessage
        id="station.arrival_report.recent"
        defaultMessage="Rider-reported arrival: <clock>{time}</clock>"
        values={{
          time: intl.formatTime(report.expectedAt, {
            timeZone: 'Asia/Singapore',
          }),
          clock: (time) => (
            <time
              className="font-semibold tabular-nums"
              dateTime={report.expectedAt}
            >
              {time}
            </time>
          ),
        }}
      />
    </p>
  );
}

type CrowdArrivalReportProps = {
  scope: ArrivalBranchScope;
  onSubmitted: () => Promise<void>;
};

export function CrowdArrivalReport({
  scope,
  onSubmitted,
}: CrowdArrivalReportProps) {
  const intl = useIntl();
  const minutesId = useId();
  const [minutesInput, setMinutesInput] = useState('0');
  const [status, setStatus] = useState<
    'idle' | 'sending' | 'sent' | 'error' | 'rate-limited'
  >('idle');
  const coolingDown = status === 'sent' || status === 'rate-limited';
  const parsedMinutes = minutesInput.trim() ? Number(minutesInput) : null;
  const minutes =
    parsedMinutes !== null &&
    Number.isInteger(parsedMinutes) &&
    parsedMinutes >= 0 &&
    parsedMinutes <= CROWD_ARRIVAL_MAX_MINUTES
      ? parsedMinutes
      : null;

  useEffect(() => {
    if (!coolingDown) return;
    const timeout = window.setTimeout(
      () => setStatus('idle'),
      CROWD_ARRIVAL_COOLDOWN_SECONDS * 1000,
    );
    return () => window.clearTimeout(timeout);
  }, [coolingDown]);

  async function submit(
    minutesToArrival: CrowdArrivalSubmission['minutesToArrival'],
  ) {
    setStatus('sending');
    const controller = new AbortController();
    const timeout = window.setTimeout(
      () => controller.abort(),
      SUBMISSION_TIMEOUT_MS,
    );
    try {
      const response = await fetch('/api/arrival-reports', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...scope, minutesToArrival }),
        signal: controller.signal,
      });
      if (!response.ok) {
        setStatus(response.status === 429 ? 'rate-limited' : 'error');
        return;
      }
    } catch {
      setStatus('error');
      return;
    } finally {
      window.clearTimeout(timeout);
    }
    setStatus('sent');
    await onSubmitted();
  }

  function submitTime(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (minutes === null) return;
    void submit(minutes);
  }

  function stepMinutes(delta: number) {
    const current =
      parsedMinutes === null || !Number.isFinite(parsedMinutes)
        ? 0
        : Math.min(
            CROWD_ARRIVAL_MAX_MINUTES,
            Math.max(0, Math.trunc(parsedMinutes)),
          );
    setMinutesInput(
      String(Math.min(CROWD_ARRIVAL_MAX_MINUTES, Math.max(0, current + delta))),
    );
  }

  return (
    <div className="mt-2 text-gray-700 text-xs dark:text-gray-200">
      {status !== 'sent' && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={submitTime}>
          <div className="flex flex-col gap-1">
            <label className="font-medium" htmlFor={minutesId}>
              <FormattedMessage
                id="station.arrival_report.minutes_away"
                defaultMessage="Minutes away (0–30)"
              />
            </label>
            <div className="inline-flex h-10 items-stretch overflow-hidden rounded-lg border border-gray-300 bg-gray-50 dark:border-gray-600 dark:bg-gray-900/80">
              <button
                aria-label={intl.formatMessage({
                  id: 'station.arrival_report.decrease_minutes',
                  defaultMessage: 'Decrease minutes',
                })}
                className="w-10 text-gray-700 text-lg hover:bg-gray-200 focus-visible:relative focus-visible:outline-2 focus-visible:outline-blue-500 disabled:opacity-40 dark:text-gray-200 dark:hover:bg-gray-700"
                disabled={status === 'sending' || coolingDown || minutes === 0}
                onClick={() => stepMinutes(-1)}
                type="button"
              >
                −
              </button>
              <input
                className="appearance-textfield w-12 border-gray-300 border-x bg-white text-center font-semibold text-gray-900 text-sm tabular-nums focus-visible:relative focus-visible:outline-2 focus-visible:outline-blue-500 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                disabled={status === 'sending' || coolingDown}
                id={minutesId}
                inputMode="numeric"
                max={CROWD_ARRIVAL_MAX_MINUTES}
                min={0}
                onChange={(event) => setMinutesInput(event.target.value)}
                required
                step={1}
                type="number"
                value={minutesInput}
              />
              <span className="self-center px-1 text-gray-500 dark:text-gray-400">
                <FormattedMessage
                  id="station.arrival_report.minute_unit"
                  defaultMessage="min"
                />
              </span>
              <button
                aria-label={intl.formatMessage({
                  id: 'station.arrival_report.increase_minutes',
                  defaultMessage: 'Increase minutes',
                })}
                className="w-10 text-gray-700 text-lg hover:bg-gray-200 focus-visible:relative focus-visible:outline-2 focus-visible:outline-blue-500 disabled:opacity-40 dark:text-gray-200 dark:hover:bg-gray-700"
                disabled={
                  status === 'sending' ||
                  coolingDown ||
                  minutes === CROWD_ARRIVAL_MAX_MINUTES
                }
                onClick={() => stepMinutes(1)}
                type="button"
              >
                +
              </button>
            </div>
          </div>
          <button
            className="min-h-10 rounded-md bg-blue-600 px-3 font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-blue-500 focus-visible:outline-offset-2 disabled:opacity-50 dark:bg-blue-500 dark:text-gray-950 dark:hover:bg-blue-400"
            disabled={status === 'sending' || coolingDown || minutes === null}
            type="submit"
          >
            <FormattedMessage
              id="station.arrival_report.send"
              defaultMessage="Send report"
            />
          </button>
        </form>
      )}
      <div aria-live="polite">
        {status === 'sending' && (
          <FormattedMessage
            id="report.submitting"
            defaultMessage="Submitting"
          />
        )}
        {status === 'sent' && (
          <FormattedMessage
            id="station.arrival_report.thanks"
            defaultMessage="Thanks. Your arrival report was shared."
          />
        )}
        {status === 'error' && (
          <p className="mt-2 text-red-700 dark:text-red-300">
            <FormattedMessage
              id="station.arrival_report.error"
              defaultMessage="Couldn’t send your report. Please try again."
            />
          </p>
        )}
        {status === 'rate-limited' && (
          <p className="mt-2 text-red-700 dark:text-red-300">
            <FormattedMessage
              id="station.arrival_report.rate_limited"
              defaultMessage="Please wait before reporting another arrival."
            />
          </p>
        )}
      </div>
    </div>
  );
}
