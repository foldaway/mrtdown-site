import {
  BoltIcon,
  CloudIcon,
  CubeIcon,
  MoonIcon,
  StarIcon,
  SunIcon,
} from '@heroicons/react/16/solid';
import type { ArrivalTiming } from './stationGuide.types';

type ArrivalMarkerBadgeProps = { number: number };

const markerIcons = [
  StarIcon,
  MoonIcon,
  CloudIcon,
  SunIcon,
  BoltIcon,
  CubeIcon,
];

export function ArrivalMarkerBadge({ number }: ArrivalMarkerBadgeProps) {
  const Icon = markerIcons[number - 1];
  return Icon ? (
    <Icon
      aria-hidden="true"
      className="size-3 shrink-0 text-gray-500/90 dark:text-gray-400/85"
    />
  ) : (
    <span
      aria-hidden="true"
      className="inline-flex size-3 shrink-0 items-center justify-center rounded-full border border-gray-500/90 font-semibold text-[8px] text-gray-600 leading-none dark:border-gray-400/85 dark:text-gray-400"
    >
      {number}
    </span>
  );
}

export function arrivalMarkerKey(timing: ArrivalTiming) {
  return JSON.stringify([timing.serviceId, timing.destinationStationId]);
}
