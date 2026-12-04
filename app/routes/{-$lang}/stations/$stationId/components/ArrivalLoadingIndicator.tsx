import { ArrowPathIcon } from '@heroicons/react/20/solid';
import { FormattedMessage } from 'react-intl';

type ArrivalLoadingIndicatorProps = { hasPreviousData?: boolean };

export function ArrivalLoadingIndicator({
  hasPreviousData,
}: ArrivalLoadingIndicatorProps) {
  return (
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
  );
}
