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
};

function serviceLabel(timing: ArrivalTiming, intl: IntlShape) {
  return getLocalizedTranslation(timing.serviceName, intl.locale);
}

export function ArrivalServiceHeading({
  timing,
  additionalTimings = [],
  showDirection = true,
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

  return (
    <div className="leading-snug">
      <p className="font-medium text-gray-800 text-sm dark:text-gray-200">
        {combined ? (
          <FormattedList
            type="conjunction"
            style="narrow"
            value={entries.map((item, index) => (
              <MarkedText key={arrivalMarkerKey(item)} number={index + 1}>
                {serviceLabel(item, intl)}
              </MarkedText>
            ))}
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
              {entries.some((item) => directionViaId(item)) && (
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

function ArrivalDestination({ timing }: ArrivalDestinationProps) {
  return (
    <FormattedMessage
      id="station.arrivals.towards"
      defaultMessage="towards {station}"
      values={{
        station: (
          <DirectionStation
            stationId={timing.destinationStationId}
            name={timing.destinationName}
          />
        ),
      }}
    />
  );
}

type DirectionStationProps = {
  stationId?: string | null;
  name?: ArrivalTiming['destinationName'];
};

function DirectionStation({ stationId, name }: DirectionStationProps) {
  const intl = useIntl();
  const label = name ? getLocalizedTranslation(name, intl.locale) : null;
  return label && stationId ? (
    <Link
      className="underline decoration-gray-400 underline-offset-2 hover:decoration-current dark:decoration-gray-500"
      params={{ stationId }}
      to="/{-$lang}/stations/$stationId"
    >
      {label}
    </Link>
  ) : (
    label
  );
}
