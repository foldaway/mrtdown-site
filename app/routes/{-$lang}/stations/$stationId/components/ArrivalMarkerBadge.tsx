import {
  CloudIcon,
  CubeIcon,
  MoonIcon,
  PuzzlePieceIcon,
  SparklesIcon,
  SunIcon,
} from '@heroicons/react/20/solid';
import type { ArrivalTiming } from './stationGuide.types';

type ArrivalMarkerBadgeProps = { number: number };

const markerIcons = [
  CubeIcon,
  CloudIcon,
  MoonIcon,
  SunIcon,
  SparklesIcon,
  PuzzlePieceIcon,
];

export function ArrivalMarkerBadge({ number }: ArrivalMarkerBadgeProps) {
  const Icon = markerIcons[number - 1];
  return Icon ? (
    <Icon
      aria-hidden="true"
      className="size-3.5 shrink-0 text-gray-500 dark:text-gray-400"
    />
  ) : (
    <span
      aria-hidden="true"
      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full border border-gray-500 font-semibold text-[9px] text-gray-700 leading-none dark:border-gray-400 dark:text-gray-200"
    >
      {number}
    </span>
  );
}

export function arrivalMarkerKey(timing: ArrivalTiming) {
  return JSON.stringify([timing.serviceId, timing.destinationStationId]);
}
