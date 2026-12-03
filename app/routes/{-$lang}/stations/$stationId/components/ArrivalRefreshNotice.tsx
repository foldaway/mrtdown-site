import { FormattedMessage } from 'react-intl';
import type { BranchArrivalState } from './stationArrivalRefresh';

type ArrivalRefreshNoticeProps = {
  state?: BranchArrivalState;
};
export function ArrivalRefreshNotice({ state }: ArrivalRefreshNoticeProps) {
  if (state?.status !== 'error') return null;
  return (
    <p
      aria-live="polite"
      className="ms-8 mt-1 text-gray-600 text-xs sm:ms-9 dark:text-gray-400"
    >
      {state.data ? (
        <FormattedMessage
          id="station.arrivals.stale"
          defaultMessage="Refresh failed. Showing the last known response; times may be out of date."
        />
      ) : (
        <FormattedMessage
          id="station.arrivals.refresh_failed"
          defaultMessage="Couldn’t load timetable"
        />
      )}
    </p>
  );
}
