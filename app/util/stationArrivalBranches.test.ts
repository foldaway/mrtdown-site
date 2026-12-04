import { describe, expect, it } from 'vitest';
import {
  arrivalNextStops,
  loopViaStationId,
  loopVisitDirections,
  nonLoopViaStationIds,
} from './stationArrivalBranches';

describe('loop arrival direction labels', () => {
  const path = ['CCK', 'PNX', 'BKP', 'SNJ', 'PTR', 'BKP', 'PNX', 'CCK'].map(
    (stationId) => ({ stationId }),
  );

  it('omits a branch-wide via where outbound and return visits disagree', () => {
    expect(loopViaStationId(path, 'BKP')).toBeUndefined();
    expect(loopViaStationId(path, 'PNX')).toBeUndefined();
  });

  it('keeps the direction for a unique boarding visit, including the loop anchor', () => {
    expect(loopViaStationId(path, 'CCK')).toBe('PNX');
    expect(loopViaStationId(path, 'SNJ')).toBe('PTR');
    expect(loopViaStationId(path, 'unknown')).toBeUndefined();
  });

  it('finds distinguishing waypoints for each visit before the loops rejoin', () => {
    const shared = ['CCK', 'SHV', 'KTH', 'TKW', 'PNX', 'BKP'];
    const returnLeg = ['BKP', 'PNX', 'TKW', 'KTH', 'SHV', 'CCK'];
    const branches = [
      { id: 'a', via: 'SNJ', other: 'PTR' },
      { id: 'b', via: 'PTR', other: 'SNJ' },
    ].map(({ id, via, other }) => ({
      id,
      lineId: 'line',
      entries: [...shared, via, other, ...returnLeg].map((stationId) => ({
        stationId,
      })),
    }));
    for (const stationId of ['SHV', 'KTH', 'TKW', 'PNX', 'BKP']) {
      const directions = loopVisitDirections(branches, stationId);
      expect(directions.get('a')).toEqual([
        {
          nextStopStationId:
            branches[0].entries[shared.indexOf(stationId) + 1].stationId,
          viaStationId: 'SNJ',
        },
        {
          nextStopStationId:
            branches[0].entries[
              branches[0].entries.findLastIndex(
                (entry) => entry.stationId === stationId,
              ) + 1
            ].stationId,
        },
      ]);
      expect(directions.get('b')?.[0].viaStationId).toBe('PTR');
      expect(directions.get('b')?.[1].viaStationId).toBeUndefined();
    }
    expect(
      loopVisitDirections([branches[0]], 'SHV').get('a')?.[0].viaStationId,
    ).toBeUndefined();
    expect(loopVisitDirections(branches, 'SNJ').size).toBe(0);
  });
});

describe('arrival next stops', () => {
  const path = [
    'CCK',
    'SHV',
    'KTH',
    'BKP',
    'SNJ',
    'BKP',
    'KTH',
    'SHV',
    'CCK',
  ].map((stationId) => ({ stationId }));

  it('assigns the direct return leg to the other reviewed platform', () => {
    expect(arrivalNextStops(path, 'SHV')).toEqual({});
    expect(arrivalNextStops(path, 'CCK')).toEqual({});
  });

  it('uses the next path entry for a unique boarding visit', () => {
    expect(arrivalNextStops(path, 'SNJ')).toEqual({
      nextStopStationId: 'BKP',
    });
  });
});

describe('non-loop arrival waypoints', () => {
  const branch = (id: string, stations: string[], lineId = 'line') => ({
    id,
    lineId,
    entries: stations.map((stationId) => ({ stationId })),
  });
  const routes = [
    branch('a', ['start', 'here', 'junction', 'via-a', 'rejoin', 'end']),
    branch('b', ['start', 'here', 'junction', 'via-b', 'rejoin', 'end']),
  ];

  it('selects a distinguishing intermediate station on each remaining route', () => {
    expect([...nonLoopViaStationIds(routes, 'here')]).toEqual([
      ['a', 'via-a'],
      ['b', 'via-b'],
    ]);
    expect(nonLoopViaStationIds(routes, 'rejoin').size).toBe(0);
    expect(nonLoopViaStationIds(routes, 'end').size).toBe(0);
  });

  it('omits redundant waypoints for a single route, identical paths or different termini/lines', () => {
    for (const paths of [
      [routes[0]],
      [routes[0], { ...routes[0], id: 'same-path' }],
      [routes[0], branch('b', ['here', 'via-b', 'other-end'])],
      [routes[0], { ...routes[1], lineId: 'other-line' }],
    ])
      expect(nonLoopViaStationIds(paths, 'here').size).toBe(0);
  });

  it('leaves loops and ambiguous repeated station visits to their own direction rules', () => {
    expect(
      nonLoopViaStationIds(
        [
          routes[0],
          branch('loop', ['end', 'here', 'via-b', 'end']),
          branch('repeat', ['start', 'here', 'via-b', 'here', 'end']),
        ],
        'here',
      ).size,
    ).toBe(0);
  });
});
