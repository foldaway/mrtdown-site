import { Popover } from '@base-ui/react/popover';
import { XMarkIcon } from '@heroicons/react/20/solid';
import { createContext, type ReactNode, useContext, useState } from 'react';
import { FormattedMessage, useIntl } from 'react-intl';
import { getLocalizedTranslation } from '~/helpers/getLocalizedTranslation';
import { ArrivalServiceHeading } from './ArrivalServiceHeading';
import { CrowdArrivalReport } from './CrowdArrivalReport';
import type { ArrivalSummaryMember } from './groupArrivalSummaries';
import { type ArrivalStates, arrivalBranchKey } from './stationArrivalRefresh';
import type { ArrivalTiming } from './stationGuide.types';

type ReportControl = {
  reportable: boolean;
};
const ReportContext = createContext<{
  branches: Map<string, ReportControl>;
  handle: Popover.Handle<string>;
} | null>(null);

function branchKey(timing: ArrivalTiming) {
  return arrivalBranchKey(
    timing.lineId,
    timing.serviceId,
    timing.destinationStationId,
  );
}

type ArrivalReportsProps = {
  stationId: string;
  timings: ArrivalTiming[];
  states: ArrivalStates;
  onArrivalReported?: () => Promise<void>;
  children: ReactNode;
};

/** Own report state and mounted forms independently of the changing arrival rows. */
export function ArrivalReports({
  stationId,
  timings,
  states,
  onArrivalReported,
  children,
}: ArrivalReportsProps) {
  const intl = useIntl();
  const [handle] = useState(() => Popover.createHandle<string>());
  const branches = new Map<string, ReportControl>();
  for (const timing of timings) {
    const key = branchKey(timing);
    const data = states[key]?.data;
    branches.set(key, {
      reportable: Boolean(
        data &&
          ((data.source === 'scheduled' &&
            data.timings.some(({ departures }) => departures.length > 0)) ||
            (data.scope.stationId !== data.scope.destinationStationId &&
              (data.source === 'unavailable' || !data.coverage.complete))),
      ),
    });
  }
  if (!onArrivalReported) return children;
  return (
    <Popover.Root handle={handle}>
      {({ payload }) => {
        const activeKeys = new Set<string>(
          payload ? (JSON.parse(payload) as string[]) : [],
        );
        return (
          <>
            <ReportContext.Provider value={{ branches, handle }}>
              {children}
            </ReportContext.Provider>
            <Popover.Portal keepMounted>
              <Popover.Positioner
                align="end"
                collisionPadding={16}
                side="bottom"
                sideOffset={8}
              >
                <Popover.Popup className="z-50 w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-gray-200 bg-white p-3 text-gray-800 shadow-xl outline-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-100">
                  <div className="flex items-center justify-between gap-2">
                    <Popover.Title className="font-semibold text-sm">
                      <FormattedMessage
                        id="station.arrival_report.summary"
                        defaultMessage="Report an arrival"
                      />
                    </Popover.Title>
                    <Popover.Close
                      aria-label={intl.formatMessage({
                        id: 'general.close',
                        defaultMessage: 'Close',
                      })}
                      className="rounded p-1 text-gray-500 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-500 dark:text-gray-400 dark:hover:bg-gray-700"
                    >
                      <XMarkIcon aria-hidden={true} className="size-4" />
                    </Popover.Close>
                  </div>
                  <p className="mt-1 text-gray-600 text-xs dark:text-gray-300">
                    <FormattedMessage
                      id="station.arrival_report.explainer"
                      defaultMessage="At this station? Share the arrival time shown on the station display for this service."
                    />
                  </p>
                  <div className="mt-3 max-h-[min(70vh,var(--available-height))] overflow-y-auto">
                    {[
                      ...new Map(
                        timings.map((timing) => [branchKey(timing), timing]),
                      ),
                    ].map(([key, timing]) => {
                      if (timing.destinationStationId == null) return null;
                      const visible =
                        activeKeys.has(key) && branches.get(key)?.reportable;
                      return (
                        <fieldset
                          aria-label={getLocalizedTranslation(
                            timing.serviceName,
                            intl.locale,
                          )}
                          className="min-w-0 border-gray-200 border-t py-3 last:pb-0 dark:border-gray-700"
                          hidden={!visible}
                          key={key}
                        >
                          {activeKeys.size > 1 && (
                            <ArrivalServiceHeading
                              showDirection={false}
                              timing={timing}
                            />
                          )}
                          <CrowdArrivalReport
                            scope={{
                              stationId,
                              lineId: timing.lineId,
                              serviceId: timing.serviceId,
                              destinationStationId: timing.destinationStationId,
                            }}
                            onSubmitted={onArrivalReported}
                          />
                        </fieldset>
                      );
                    })}
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </>
        );
      }}
    </Popover.Root>
  );
}

export function useArrivalReportButton(members: ArrivalSummaryMember[]) {
  const intl = useIntl();
  const context = useContext(ReportContext);
  if (!context) return null;
  const keys = members
    .filter(({ showReports }) => showReports !== false)
    .map(({ arrivalTiming }) => branchKey(arrivalTiming))
    .filter((key) => context.branches.get(key)?.reportable);
  if (!keys.length) return null;
  // Base UI syncs the active payload by identity; an array would change on every render.
  return (
    <Popover.Trigger
      aria-label={intl.formatMessage({
        id: 'station.arrival_report.summary',
        defaultMessage: 'Report an arrival',
      })}
      className="inline-flex min-h-6 cursor-pointer items-center rounded px-1 text-gray-600 text-xs leading-snug underline decoration-gray-400 underline-offset-2 hover:text-gray-900 hover:decoration-current focus-visible:outline-2 focus-visible:outline-blue-500 data-popup-open:text-gray-900 dark:text-gray-400 dark:decoration-gray-600 dark:data-popup-open:text-gray-100 dark:hover:text-gray-100"
      handle={context.handle}
      payload={JSON.stringify(keys)}
    >
      <FormattedMessage
        id="station.arrival_report.short_label"
        defaultMessage="Report"
      />
    </Popover.Trigger>
  );
}
