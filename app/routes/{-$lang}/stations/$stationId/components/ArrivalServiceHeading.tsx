import { ArrowRightCircleIcon } from '@heroicons/react/20/solid';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import {
  FormattedList,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from 'react-intl';
import { getLocalizedTranslation } from '~/helpers/getLocalizedTranslation';
import { ArrivalMarkerBadge, arrivalMarkerKey } from './ArrivalMarkerBadge';
import type { ArrivalTiming } from './stationGuide.types';

type ArrivalServiceHeadingProps = {
  timing: ArrivalTiming;
  additionalTimings?: ArrivalTiming[];
  showDirection?: boolean;
  directToDestination?: boolean;
};

function serviceLabel(timing: ArrivalTiming, intl: IntlShape) {
  return getLocalizedTranslation(timing.serviceName, intl.locale);
}

export function ArrivalServiceHeading({
  timing,
  additionalTimings = [],
  showDirection = true,
  directToDestination = false,
}: ArrivalServiceHeadingProps) {
  const intl = useIntl();
  const entries = [
    ...new Map(
      [timing, ...additionalTimings].map((item) => [
        arrivalMarkerKey(item),
        item,
      ]),
    ).values(),
  ];
  const combined = entries.length > 1;
  const commonDestination =
    combined &&
    timing.destinationName &&
    entries.every(
      (item) => item.destinationStationId === timing.destinationStationId,
    );
  const hasDirection =
    showDirection &&
    entries.some((item) => directionViaId(item) || item.destinationName);
  const hasVia = entries.some((item) => directionViaId(item));
  const sharedNextStop =
    entries.every(
      (item) =>
        item.nextStopStationId != null &&
        item.nextStopStationId === timing.nextStopStationId,
    ) && !hasVia;

  return (
    <div className="leading-snug">
      <p className="font-medium text-gray-800 text-sm dark:text-gray-200">
        {combined ? (
          <FormattedList
            type="conjunction"
            style="narrow"
            value={entries.map((item, index) =>
              directToDestination ? (
                serviceLabel(item, intl)
              ) : (
                <MarkedText key={arrivalMarkerKey(item)} number={index + 1}>
                  {serviceLabel(item, intl)}
                </MarkedText>
              ),
            )}
          />
        ) : (
          serviceLabel(timing, intl)
        )}
      </p>
      {hasDirection && (
        <p className="text-gray-600 text-xs dark:text-gray-400">
          {commonDestination ? (
            <>
              <ArrivalDestination timing={timing} />
              {hasVia && (
                <>
                  {' · '}
                  <FormattedList
                    type="conjunction"
                    style="narrow"
                    value={entries.flatMap((item, index) =>
                      directionViaId(item) ? (
                        <MarkedText
                          key={arrivalMarkerKey(item)}
                          number={index + 1}
                        >
                          <ArrivalVia timing={item} />
                        </MarkedText>
                      ) : (
                        []
                      ),
                    )}
                  />
                </>
              )}
              {sharedNextStop && <ArrivalNextStation timing={timing} />}
            </>
          ) : combined ? (
            <FormattedList
              type="conjunction"
              style="narrow"
              value={entries.map((item, index) => (
                <MarkedText key={arrivalMarkerKey(item)} number={index + 1}>
                  <ArrivalDirection timing={item} />
                </MarkedText>
              ))}
            />
          ) : (
            <ArrivalDirection timing={timing} />
          )}
        </p>
      )}
    </div>
  );
}

type MarkedTextProps = { children: ReactNode; number: number };

function MarkedText({ children, number }: MarkedTextProps) {
  return (
    <span>
      {children}
      <span className="ms-1 inline-flex align-middle">
        <ArrivalMarkerBadge number={number} />
      </span>
    </span>
  );
}

function directionViaId(timing: ArrivalTiming) {
  return timing.viaStationId &&
    timing.viaStationName &&
    timing.viaStationId !== timing.destinationStationId
    ? timing.viaStationId
    : null;
}

type ArrivalDirectionProps = { timing: ArrivalTiming };

function ArrivalDirection({ timing }: ArrivalDirectionProps) {
  const viaId = directionViaId(timing);
  if (!timing.destinationName)
    return viaId ? <ArrivalVia timing={timing} /> : null;
  return (
    <>
      <ArrivalDestination timing={timing} />
      {viaId && (
        <>
          {' '}
          <ArrivalVia timing={timing} />
        </>
      )}
      {!viaId && <ArrivalNextStation timing={timing} />}
    </>
  );
}

type ArrivalViaProps = { timing: ArrivalTiming };

function ArrivalVia({ timing }: ArrivalViaProps) {
  return (
    <FormattedMessage
      id="station.arrivals.via"
      defaultMessage="via {station}"
      values={{
        station: (
          <DirectionStation
            stationId={timing.viaStationId}
            name={timing.viaStationName}
          />
        ),
      }}
    />
  );
}

type ArrivalDestinationProps = { timing: ArrivalTiming };

function ArrivalNextStation({ timing }: ArrivalDestinationProps) {
  if (!timing.nextStopStationId) return null;
  if (timing.nextStopStationId === timing.destinationStationId)
    return (
      <>
        {' '}
        <FormattedMessage
          id="station.arrivals.next_station_suffix"
          defaultMessage="(next station)"
        />
      </>
    );
  if (!timing.nextStopStationName) return null;
  return (
    <>
      {' · '}
      <FormattedMessage
        id="station.arrivals.next_station"
        defaultMessage="next station {station}"
        values={{
          station: (
            <DirectionStation
              stationId={timing.nextStopStationId}
              name={timing.nextStopStationName}
            />
          ),
        }}
      />
    </>
  );
}

function ArrivalDestination({ timing }: ArrivalDestinationProps) {
  const intl = useIntl();
  const stationName = timing.destinationName
    ? getLocalizedTranslation(timing.destinationName, intl.locale)
    : null;
  if (!stationName) return null;
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <ArrowRightCircleIcon
        aria-hidden="true"
        className="size-3.5 shrink-0"
        data-slot="direction"
      />
      <DirectionStation
        accessibleLabel={intl.formatMessage(
          {
            id: 'station.arrivals.towards',
            defaultMessage: 'towards {station}',
          },
          { station: stationName },
        )}
        stationId={timing.destinationStationId}
        name={timing.destinationName}
      />
    </span>
  );
}

type DirectionStationProps = {
  accessibleLabel?: string;
  stationId?: string | null;
  name?: ArrivalTiming['destinationName'];
};

function DirectionStation({
  accessibleLabel,
  stationId,
  name,
}: DirectionStationProps) {
  const intl = useIntl();
  const label = name ? getLocalizedTranslation(name, intl.locale) : null;
  return label && stationId ? (
    <Link
      aria-label={accessibleLabel}
      className="underline decoration-gray-400 underline-offset-2 hover:decoration-current dark:decoration-gray-500"
      params={{ stationId }}
      to="/{-$lang}/stations/$stationId"
    >
      {label}
    </Link>
  ) : accessibleLabel ? (
    <>
      <span className="sr-only">{accessibleLabel}</span>
      <span aria-hidden="true">{label}</span>
    </>
  ) : (
    label
  );
}
