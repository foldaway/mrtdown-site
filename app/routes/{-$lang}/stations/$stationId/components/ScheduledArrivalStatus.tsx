import type { ReactNode } from 'react';
import { FormattedMessage, type IntlShape, useIntl } from 'react-intl';
import { getLocalizedTranslation } from '~/helpers/getLocalizedTranslation';
import type { StationArrivalsV2 } from '~/util/stationArrivalsV2';
import { ArrivalLoadingIndicator } from './ArrivalLoadingIndicator';
import { ArrivalMarkerBadge, arrivalMarkerKey } from './ArrivalMarkerBadge';
import { ArrivalServiceRow } from './ArrivalServiceRow';
import {
  ArrivalTimeValue,
  ArrivalTimingDisplay,
  NoArrivalTimes,
} from './ArrivalTimingDisplay';
import type { ArrivalTiming } from './stationGuide.types';

type ScheduledResponse = Extract<StationArrivalsV2, { source: 'scheduled' }>;
type ScheduledDeparture =
  ScheduledResponse['timings'][number]['departures'][number];
type ArrivalMarker = {
  key: string;
  number: number;
  accessibleLabel: string;
};

type ScheduledArrivalStatusProps = {
  data: ScheduledResponse;
  heading: ReactNode;
  reportButton?: ReactNode;
  loading?: boolean;
  lineColor: string;
  now: number | null;
  departureServices?: ReadonlyMap<ScheduledDeparture, ArrivalTiming[]>;
  services?: ArrivalTiming[];
  showServiceMarkers?: boolean;
  stackOnMobile?: boolean;
};

export function ScheduledArrivalStatus({
  data,
  heading,
  reportButton,
  loading,
  lineColor,
  now,
  departureServices,
  services = [],
  showServiceMarkers = true,
  stackOnMobile,
}: ScheduledArrivalStatusProps) {
  const intl = useIntl();
  // A fresh response can be newer than the last sampled client clock.
  const emptyWindow =
    data.coverage.complete &&
    now != null &&
    Math.max(now, Date.parse(data.window.startInstant)) <
      Date.parse(data.window.endInstant);
  const timings = data.timings.map((timing) => ({
    ...timing,
    // Advance to the next scheduled train between refreshes rather than
    // turning an elapsed countdown into a large clock time.
    departures: timing.departures.filter(
      ({ time }) => now == null || Date.parse(time) > now,
    ),
  }));
  const hasDepartures = timings.some(({ departures }) => departures.length > 0);

  if (!hasDepartures) {
    return (
      <ArrivalServiceRow
        heading={heading}
        indicator={loading ? <ArrivalLoadingIndicator hasPreviousData /> : null}
        lineColor={lineColor}
        platformLabels={[
          ...new Set(
            (
              timings.length > 0
                ? timings.flatMap(({ platforms }) =>
                    platforms.map(({ label }) => label),
                  )
                : services.flatMap(({ platformLabels }) => platformLabels)
            ).filter((label) => label.trim().length > 0),
          ),
        ]}
        stackOnMobile={stackOnMobile}
      >
        <ArrivalTimingDisplay
          inlineReport={stackOnMobile}
          reportButton={reportButton}
        >
          <NoArrivalTimes
            elapsed={data.timings.some(
              ({ departures }) => departures.length > 0,
            )}
            emptyWindow={emptyWindow}
          />
        </ArrivalTimingDisplay>
      </ArrivalServiceRow>
    );
  }

  const firstTimedGroup = timings.find(
    ({ departures }) => departures.length > 0,
  );
  return (
    <div className="space-y-1">
      {timings.map((timing, index) => {
        const departures = timing.departures.slice(0, 3);
        const markers = showServiceMarkers
          ? buildDepartureMarkers(
              departures,
              departureServices,
              services,
              intl.locale,
            )
          : departures.map(() => []);
        return (
          <div
            className="border-gray-200 dark:border-gray-700 [&+&]:border-t [&+&]:pt-1"
            key={JSON.stringify(timing.platforms.map(({ id }) => id))}
          >
            <ArrivalServiceRow
              alternativePlatforms={timing.platforms.length > 1}
              heading={heading}
              indicator={
                loading && timing === firstTimedGroup ? (
                  <ArrivalLoadingIndicator hasPreviousData />
                ) : null
              }
              lineColor={lineColor}
              platformLabels={[
                ...new Set(timing.platforms.map(({ label }) => label)),
              ]}
              stackOnMobile={stackOnMobile}
            >
              <ArrivalTimingDisplay
                inlineReport={stackOnMobile}
                reportButton={timing === firstTimedGroup ? reportButton : null}
              >
                {departures.length > 0 ? (
                  <div className="flex flex-1 flex-col">
                    {now == null && (
                      <p className="pt-1.5 text-[11px] text-gray-500 dark:text-gray-400">
                        <FormattedMessage
                          id="station.arrivals.scheduled_label"
                          defaultMessage="Scheduled"
                        />
                      </p>
                    )}
                    <div
                      className="-mx-2 grid min-h-8 flex-1 items-stretch"
                      style={{
                        gridTemplateColumns: `${'2.25rem '.repeat(departures.length - 1)}minmax(0, 1fr)`,
                      }}
                    >
                      {departures.map((departure, index) => (
                        <DepartureTime
                          departure={departure}
                          following={index > 0}
                          key={JSON.stringify([departure, index])}
                          now={now}
                          showUnit={index === departures.length - 1}
                          markers={markers[index]}
                        />
                      ))}
                    </div>
                  </div>
                ) : (
                  <NoArrivalTimes
                    elapsed={data.timings[index].departures.length > 0}
                    emptyWindow={emptyWindow}
                  />
                )}
              </ArrivalTimingDisplay>
            </ArrivalServiceRow>
          </div>
        );
      })}
    </div>
  );
}

type DepartureTimeProps = {
  departure: ScheduledDeparture;
  following?: boolean;
  now: number | null;
  showUnit: boolean;
  markers: ArrivalMarker[];
};

function DepartureTime({
  departure,
  following,
  now,
  showUnit,
  markers,
}: DepartureTimeProps) {
  const intl = useIntl();
  const duration =
    now == null
      ? null
      : formatWait(
          Math.ceil((Date.parse(departure.time) - now) / 60_000),
          intl,
          showUnit,
        );
  const clock = (
    <time dateTime={departure.time}>
      {formatClockTime(departure.time, intl)}
    </time>
  );

  const timeValue = (
    <ArrivalTimeValue clock={now == null} secondary={following}>
      {departure.precision !== 'exact' && <ApproximateTime />}
      {duration ?? clock}
    </ArrivalTimeValue>
  );
  const value =
    markers.length > 0 ? (
      <span className="flex min-w-0 max-w-full flex-col items-center">
        {timeValue}
        <span className="flex gap-0.5 pt-0.5">
          {markers.map((marker) => (
            <ArrivalMarkerBadge key={marker.key} number={marker.number} />
          ))}
          <span className="sr-only">
            {intl.formatList(
              markers.map(({ accessibleLabel }) => accessibleLabel),
              { type: 'conjunction', style: 'narrow' },
            )}
          </span>
        </span>
      </span>
    ) : (
      timeValue
    );

  return following ? (
    <span
      className={`inline-flex min-w-0 items-center border-gray-200/80 border-s py-1.5 dark:border-white/10 ${showUnit ? 'justify-start ps-2 text-start' : 'justify-center text-center'}`}
    >
      <FormattedMessage
        id="station.arrival_timings.then"
        defaultMessage="<label>then</label> {time}"
        values={{
          label: (label) => <span className="sr-only">{label}</span>,
          time: value,
        }}
      />
    </span>
  ) : (
    <span className="inline-flex min-w-0 items-center justify-center py-1.5 text-center">
      {value}
    </span>
  );
}

function buildDepartureMarkers(
  departures: ScheduledDeparture[],
  departureServices: ScheduledArrivalStatusProps['departureServices'],
  services: ArrivalTiming[],
  locale: string,
) {
  if (services.length < 2) return departures.map(() => []);
  const entries = services.map((service, index) => {
    const destination = service.destinationName
      ? getLocalizedTranslation(service.destinationName, locale)
      : service.destinationCode;
    const serviceName = getLocalizedTranslation(service.serviceName, locale);
    return {
      key: arrivalMarkerKey(service),
      number: index + 1,
      accessibleLabel: `${serviceName}, ${destination}`,
    };
  });
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  return departures.map((departure) => {
    const markers = new Map<string, ArrivalMarker>();
    for (const service of departureServices?.get(departure) ?? services) {
      const key = arrivalMarkerKey(service);
      const marker = byKey.get(key);
      if (marker) markers.set(key, marker);
    }
    return [...markers.values()];
  });
}

function formatWait(minutes: number, intl: IntlShape, showUnit: boolean) {
  const unit = (text: ReactNode) => (
    <span
      className={
        showUnit
          ? 'font-medium text-gray-500 text-xs tracking-normal dark:text-gray-400'
          : 'sr-only'
      }
    >
      {text}
    </span>
  );
  return intl.formatMessage(
    {
      id: 'station.arrival_timings.compact_minutes',
      defaultMessage: '{minutes, number} <unit>mins</unit>',
    },
    { minutes, unit },
  );
}

function formatClockTime(time: string, intl: IntlShape) {
  return intl.formatTime(time, { timeZone: 'Asia/Singapore' });
}

function ApproximateTime() {
  return (
    <>
      <span aria-hidden="true">≈</span>
      <span className="sr-only">
        <FormattedMessage
          id="station.arrivals.approximate_scheduled"
          defaultMessage="Approximate scheduled"
        />{' '}
      </span>
    </>
  );
}
