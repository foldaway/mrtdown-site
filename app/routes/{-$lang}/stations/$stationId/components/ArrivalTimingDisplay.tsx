import { ArrowPathIcon } from '@heroicons/react/20/solid';
import type { ReactNode } from 'react';
import { FormattedMessage } from 'react-intl';

type ArrivalTimingDisplayProps = {
  children?: ReactNode;
  loading?: boolean;
  hasPreviousData?: boolean;
  reportButton?: ReactNode;
  inlineReport?: boolean;
};

export function ArrivalTimingDisplay({
  children,
  loading,
  hasPreviousData,
  reportButton,
  inlineReport,
}: ArrivalTimingDisplayProps) {
  return (
    <div
      className={`flex min-h-10 items-stretch justify-center gap-x-2 rounded-lg bg-gray-50 px-2 text-start ring-1 ring-gray-200/80 ring-inset dark:bg-gray-900/45 dark:ring-white/10 ${inlineReport ? 'flex-row' : 'flex-col sm:flex-row'}`}
    >
      <div className="flex min-w-0 flex-1 items-stretch gap-x-2">
        {loading && (
          <output className="flex shrink-0 items-center text-gray-500 dark:text-gray-400">
            <ArrowPathIcon aria-hidden={true} className="size-4 animate-spin" />
            <span className="sr-only">
              {hasPreviousData ? (
                <FormattedMessage
                  id="station.arrivals.refreshing"
                  defaultMessage="Refreshing arrivals… Showing the last known response."
                />
              ) : (
                <FormattedMessage
                  id="station.arrivals.loading"
                  defaultMessage="Checking timetable…"
                />
              )}
            </span>
          </output>
        )}
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          {children}
        </div>
      </div>
      {reportButton && (
        <div
          className={`flex shrink-0 items-center ${inlineReport ? 'py-1.5' : 'pb-1 sm:py-1.5'}`}
        >
          {reportButton}
        </div>
      )}
    </div>
  );
}

type ArrivalTimeValueProps = {
  children: ReactNode;
  clock?: boolean;
  secondary?: boolean;
};

export function ArrivalTimeValue({
  children,
  clock,
  secondary,
}: ArrivalTimeValueProps) {
  return (
    <span
      className={`font-semibold leading-none ${clock ? 'text-sm' : 'text-lg sm:text-xl'} ${secondary ? 'text-gray-600 dark:text-gray-400' : 'text-gray-950 dark:text-white'}`}
    >
      {children}
    </span>
  );
}

type NoArrivalTimesProps = { emptyWindow?: boolean; elapsed?: boolean };

export function NoArrivalTimes({ emptyWindow, elapsed }: NoArrivalTimesProps) {
  return (
    <p
      aria-live="polite"
      className="py-1.5 text-gray-600 text-xs leading-relaxed dark:text-gray-400"
    >
      {emptyWindow ? (
        elapsed ? (
          <FormattedMessage
            id="station.arrivals.no_upcoming_times"
            defaultMessage="No upcoming times"
          />
        ) : (
          <FormattedMessage
            id="station.arrivals.empty_window"
            defaultMessage="None in the next hour"
          />
        )
      ) : (
        <FormattedMessage
          id="station.arrivals.timetable_unavailable"
          defaultMessage="Timetable unavailable"
        />
      )}
    </p>
  );
}
