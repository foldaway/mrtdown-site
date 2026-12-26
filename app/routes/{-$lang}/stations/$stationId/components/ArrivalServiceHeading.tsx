import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { FormattedMessage, type IntlShape, useIntl } from 'react-intl';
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

type SlashItem = { key: string; content: ReactNode };

function slashJoin(
  items: SlashItem[],
  size: 'title' | 'subtitle',
): ReactNode[] {
  return items.flatMap(({ key, content }, index) =>
    index === 0
      ? [content]
      : [
          <ArrivalSeparator key={`slash-${key}`} kind="slash" size={size} />,
          content,
        ],
  );
}

type ArrivalSeparatorProps = {
  kind: 'dot' | 'slash';
  size?: 'title' | 'subtitle';
};

function ArrivalSeparator({ kind, size = 'subtitle' }: ArrivalSeparatorProps) {
  const dimensions =
    kind === 'dot' ? 'h-3 w-2' : size === 'title' ? 'size-4' : 'h-3 w-4';
  const color =
    kind === 'dot'
      ? 'text-gray-500 dark:text-gray-400/90'
      : 'text-gray-500/80 dark:text-gray-400/70';
  return (
    <span className={`mx-1.5 inline-flex align-middle ${color} ${dimensions}`}>
      <svg
        aria-hidden="true"
        className={dimensions}
        data-separator={kind}
        viewBox={
          kind === 'dot'
            ? '0 0 8 12'
            : size === 'title'
              ? '0 0 16 16'
              : '0 0 16 12'
        }
      >
        {kind === 'dot' ? (
          <circle cx="4" cy="6" r="3" fill="currentColor" />
        ) : (
          <path
            d={
              size === 'title'
                ? 'M7.25 1H15.75L8.75 15H0.25Z'
                : 'M6.25 1H14.75L9.75 11H1.25Z'
            }
            fill="currentColor"
          />
        )}
      </svg>
      <span className="sr-only">{kind === 'dot' ? ', ' : ' / '}</span>
    </span>
  );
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
  const sharedServiceGroup =
    showDirection &&
    timing.serviceGroupId &&
    entries.every((item) => item.serviceGroupId === timing.serviceGroupId)
      ? timing.serviceGroupName
      : undefined;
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
  const sharedNextStop = entries.every(
    (item) =>
      item.nextStopStationId != null &&
      item.nextStopStationId === timing.nextStopStationId,
  );

  return (
    <div className="leading-snug">
      <p className="font-medium text-gray-800 text-sm dark:text-gray-200">
        {sharedServiceGroup
          ? getLocalizedTranslation(sharedServiceGroup, intl.locale)
          : combined
            ? slashJoin(
                entries.map((item, index) => ({
                  key: arrivalMarkerKey(item),
                  content: directToDestination ? (
                    serviceLabel(item, intl)
                  ) : (
                    <MarkedText key={arrivalMarkerKey(item)} number={index + 1}>
                      {serviceLabel(item, intl)}
                    </MarkedText>
                  ),
                })),
                'title',
              )
            : serviceLabel(timing, intl)}
        {sharedNextStop && <ArrivalNextStation timing={timing} />}
      </p>
      {hasDirection && (
        <p className="text-gray-600 text-xs dark:text-gray-400">
          <FormattedMessage
            id="station.arrivals.towards"
            defaultMessage="Towards {station}"
            values={{
              station: commonDestination ? (
                <>
                  <ArrivalDestination timing={timing} />
                  {hasVia &&
                    entries.flatMap((item, index) =>
                      directionViaId(item)
                        ? [
                            <span
                              className="ms-4 inline-flex"
                              key={arrivalMarkerKey(item)}
                            >
                              {' '}
                              <MarkedText number={index + 1}>
                                <ArrivalVia timing={item} />
                              </MarkedText>
                            </span>,
                          ]
                        : [],
                    )}
                </>
              ) : combined ? (
                entries.map((item, index) => (
                  <span key={arrivalMarkerKey(item)}>
                    {index > 0 && ' '}
                    <span className={`${index > 0 ? 'ms-4' : ''} inline-flex`}>
                      <MarkedText number={index + 1}>
                        <ArrivalDirection timing={item} />
                      </MarkedText>
                    </span>
                  </span>
                ))
              ) : (
                <ArrivalDirection timing={timing} />
              ),
            }}
          />
        </p>
      )}
    </div>
  );
}

type MarkedTextProps = { children: ReactNode; number: number };

function MarkedText({ children, number }: MarkedTextProps) {
  return (
    <span>
      <span className="me-1 inline-flex align-middle">
        <ArrivalMarkerBadge number={number} />
      </span>
      {children}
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

function ArrivalNextStation({ timing }: ArrivalDestinationProps) {
  if (!timing.nextStopStationId) return null;
  if (timing.nextStopStationId === timing.destinationStationId)
    return (
      <span className="text-gray-600 text-xs dark:text-gray-400">
        {' '}
        <FormattedMessage
          id="station.arrivals.next_station_suffix"
          defaultMessage="(next station)"
        />
      </span>
    );
  if (!timing.nextStopStationName) return null;
  return (
    <span className="text-gray-600 text-xs dark:text-gray-400">
      <ArrivalSeparator kind="dot" />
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
    </span>
  );
}

function ArrivalDestination({ timing }: ArrivalDestinationProps) {
  if (!timing.destinationName) return null;
  return (
    <DirectionStation
      stationId={timing.destinationStationId}
      name={timing.destinationName}
    />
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
      className="text-gray-700 underline decoration-gray-400 underline-offset-2 hover:decoration-current dark:text-gray-300 dark:decoration-gray-500"
      params={{ stationId }}
      to="/{-$lang}/stations/$stationId"
    >
      {label}
    </Link>
  ) : accessibleLabel ? (
    <>
      <span className="sr-only">{accessibleLabel}</span>
      <span aria-hidden="true" className="text-gray-700 dark:text-gray-300">
        {label}
      </span>
    </>
  ) : label ? (
    <span className="text-gray-700 dark:text-gray-300">{label}</span>
  ) : null;
}
