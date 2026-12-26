import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'react-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildScheduledStationArrivalLines } from '~/util/scheduledStationArrivals';
import {
  departure,
  display,
  result,
} from '~/util/scheduledStationArrivals.fixture';
import {
  type StationArrivalsV2,
  serializeStationArrivalsV2,
} from '~/util/stationArrivalsV2';
import { ArrivalReports } from './ArrivalReports';
import { ArrivalServiceHeading } from './ArrivalServiceHeading';
import { CrowdArrivalReport } from './CrowdArrivalReport';
import {
  buildStationArrivalRows,
  groupArrivalSummaries,
  sharedArrivalDisplay,
} from './groupArrivalSummaries';
import { ServiceArrivalSummary } from './PlatformArrivalSummary';
import { StationGuide } from './StationGuide';
import {
  type ArrivalStates,
  arrivalBranchKey,
  createArrivalRefresh,
} from './stationArrivalRefresh';
import type { ArrivalLine } from './stationGuide.types';
import { TimetableSources } from './TimetableSources';

type MockLinkProps = {
  children: React.ReactNode;
  params?: { stationId?: string };
  'aria-label'?: string;
};
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params,
    'aria-label': accessibleLabel,
  }: MockLinkProps) => (
    <a
      href="/stations"
      aria-label={accessibleLabel}
      data-station-id={params?.stationId}
    >
      {children}
    </a>
  ),
}));
const scheduled = serializeStationArrivalsV2({
  source: 'scheduled',
  reason: 'complete',
  scheduled: buildScheduledStationArrivalLines(
    {
      ...result,
      complete: true,
      departures: [
        departure,
        {
          ...departure,
          departureInstant: '2026-10-24T16:15:00Z',
          precision: 'approximate',
          timepoint: 0,
          stopSequence: '002',
        },
        {
          ...departure,
          departureInstant: '2026-10-24T16:20:00Z',
          stopSequence: '003',
        },
        {
          ...departure,
          departureInstant: '2026-10-24T16:12:00Z',
          platformIds: ['c'],
          stopSequence: '004',
        },
      ],
    },
    display,
  ),
});
const timing: ArrivalLine['arrivalTimings'][number] = {
  ...display,
  ...scheduled.scope,
  platformLabels: ['A', 'B'],
};
const recentCrowdArrival = {
  reportedAt: '2026-10-24T16:08:00Z',
  expectedAt: '2026-10-24T16:11:00Z',
  expiresAt: '2026-10-24T16:12:00Z',
};
const lines = [{ lineId: timing.lineId, arrivalTimings: [timing, timing] }];
const key = arrivalBranchKey(
  timing.lineId,
  timing.serviceId,
  timing.destinationStationId,
);
function renderRow(
  data: StationArrivalsV2 | null,
  status: 'ready' | 'error' | 'loading' = 'ready',
  now: number | null = Date.parse('2026-10-24T16:08:30Z'),
  onArrivalReported?: () => Promise<void>,
) {
  return renderToStaticMarkup(
    <IntlProvider locale="en-SG" defaultLocale="en-SG">
      <ArrivalReports
        stationId={scheduled.scope.stationId}
        timings={[timing]}
        states={{ [key]: { data, status } }}
        onArrivalReported={onArrivalReported}
      >
        <ServiceArrivalSummary
          arrivalTiming={timing}
          arrivalState={{ data, status }}
          lineColor="#123456"
          now={now}
        />
      </ArrivalReports>
    </IntlProvider>,
  );
}
function response(data = scheduled) {
  return Response.json({ success: true, data });
}
function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('station guide arrival sources', () => {
  it.each([
    { status: 'ready' as const, complete: false },
    { status: 'error' as const, complete: true },
    { status: 'error' as const, complete: false },
  ])(
    'keeps platform directions on unmerged $status schedules with complete=$complete',
    ({ status, complete }) => {
      if (scheduled.source !== 'scheduled') throw new Error('fixture');
      const stationName = (value: string) => ({
        ...display.destinationName,
        'en-SG': value,
      });
      const branches = [
        { serviceId: 'BPLRT_A', viaId: 'SNJ', viaName: 'Senja' },
        { serviceId: 'BPLRT_B', viaId: 'PTR', viaName: 'Petir' },
      ].map((service) => ({
        ...timing,
        lineId: 'BPLRT',
        serviceId: service.serviceId,
        destinationStationId: 'CCK',
        destinationName: stationName('Choa Chu Kang'),
        isLoop: true as const,
        loopVisits: [
          {
            nextStopStationId: service.viaId,
            viaStationId: service.viaId,
            viaStationName: stationName(service.viaName),
          },
          { nextStopStationId: 'PNX' },
        ],
      }));
      const states: ArrivalStates = Object.fromEntries(
        branches.map((branch) => [
          arrivalBranchKey(
            branch.lineId,
            branch.serviceId,
            branch.destinationStationId,
          ),
          {
            status,
            data: {
              ...scheduled,
              scope: {
                stationId: 'BKP',
                lineId: branch.lineId,
                serviceId: branch.serviceId,
                destinationStationId: 'CCK',
              },
              coverage: { ...scheduled.coverage, complete },
              timings: scheduled.timings.map((platform, index) => ({
                ...platform,
                departures: platform.departures.map((departure) => ({
                  ...departure,
                  stopSequence: index === 0 ? '14' : '6',
                })),
                platforms: [
                  { id: `BKP_BPLRT_${index + 1}`, label: String(index + 1) },
                ],
              })),
            },
          },
        ]),
      );
      // Error responses must retain headings even when their saved trains have
      // elapsed: the UI still displays those departures as stale clock times.
      const now = Date.parse(
        status === 'error' ? '2026-10-24T16:30:00Z' : '2026-10-24T16:08:30Z',
      );
      const groups = groupArrivalSummaries(branches, states, now);
      expect(groups).toHaveLength(4);
      expect(groups.every((group) => group.length === 1)).toBe(true);
      for (const [member] of groups) {
        expect(member.arrivalState?.status).toBe(status);
        expect(member.arrivalState?.data?.coverage.complete).toBe(complete);
      }
      expect(
        groups
          .flat()
          .map(({ arrivalTiming }) => arrivalTiming.viaStationId)
          .filter(Boolean),
      ).toEqual(['SNJ', 'PTR']);
      const html = renderToStaticMarkup(
        <IntlProvider locale="en-SG" defaultLocale="en-SG">
          {groups.map(([member]) => (
            <ServiceArrivalSummary
              {...member}
              key={JSON.stringify(member.arrivalState?.data)}
              lineColor="#748477"
              now={now}
            />
          ))}
        </IntlProvider>,
      );
      expect(html).toContain(
        'Towards <a href="/stations" data-station-id="CCK">Choa Chu Kang</a>',
      );
      expect(html).toContain(
        'via <a href="/stations" data-station-id="SNJ">Senja</a>',
      );
      expect(html).toContain(
        'via <a href="/stations" data-station-id="PTR">Petir</a>',
      );
      if (status === 'error') {
        expect(html).toContain('Showing the last known response');
        expect(html.match(/<time /g)).toHaveLength(8);
      } else {
        expect(html).not.toContain('<time ');
        expect(html).not.toContain('Refresh failed');
      }
    },
  );

  it('does not order loop visits using sequences from different trips', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const branch = {
      ...timing,
      isLoop: true as const,
      loopVisits: [
        {
          nextStopStationId: 'SNJ',
          viaStationId: 'SNJ',
          viaStationName: { ...display.destinationName, 'en-SG': 'Senja' },
        },
        { nextStopStationId: 'CCK' },
      ],
    };
    const data = {
      ...scheduled,
      timings: scheduled.timings.map((platform, index) => ({
        ...platform,
        platforms: [{ id: `platform-${index}`, label: String(index + 1) }],
        departures: platform.departures.map((departure) => ({
          ...departure,
          providerTripId: `trip-${index}`,
          stopSequence: index === 0 ? '2' : '6',
        })),
      })),
    };
    const groups = groupArrivalSummaries(
      [branch],
      {
        [arrivalBranchKey(
          branch.lineId,
          branch.serviceId,
          branch.destinationStationId,
        )]: { status: 'ready', data },
      },
      null,
    );
    expect(groups).toHaveLength(2);
    expect(
      groups.map(([member]) => [
        member.arrivalTiming.viaStationId,
        member.arrivalTiming.nextStopStationId,
      ]),
    ).toEqual([
      [undefined, undefined],
      [undefined, undefined],
    ]);
  });

  it('shows the destination and waypoint together for a non-loop service', () => {
    const viaTiming = {
      ...timing,
      viaStationId: 'waypoint',
      viaStationName: { ...display.destinationName, 'en-SG': 'Waypoint' },
    };
    const render = (arrivalTiming: typeof timing) =>
      renderToStaticMarkup(
        <IntlProvider locale="en-SG" defaultLocale="en-SG">
          <ArrivalServiceHeading timing={arrivalTiming} />
        </IntlProvider>,
      );
    expect(render(viaTiming)).toContain(
      `Towards <a href="/stations" data-station-id="${timing.destinationStationId}">Destination</a> via <a href="/stations" data-station-id="waypoint">Waypoint</a>`,
    );
    expect(
      render({
        ...viaTiming,
        viaStationId: timing.destinationStationId ?? undefined,
      }),
    ).not.toContain('via ');
    expect(render({ ...viaTiming, viaStationName: undefined })).not.toContain(
      'via ',
    );
    expect(render(timing)).toContain('>Towards <a');
    expect(render(timing).replace(/<[^>]*>/g, '')).toContain(
      'Towards Destination',
    );
    expect(render(timing)).not.toContain('via ');
  });

  it('uses the supplied service name in each language', () => {
    const eastbound = {
      ...timing,
      serviceId: 'EWL_MAIN_E',
      serviceName: {
        ...timing.serviceName,
        'en-SG': 'Main Branch (Eastbound)',
        'zh-Hans': '主干线（往东方向）',
      },
    };
    for (const [locale, name] of [
      ['en-SG', 'Main Branch (Eastbound)'],
      ['zh-Hans', '主干线（往东方向）'],
    ]) {
      const html = renderToStaticMarkup(
        <IntlProvider
          locale={locale}
          defaultLocale="en-SG"
          messages={{
            'station.arrivals.towards':
              locale === 'zh-Hans' ? '开往{station}' : 'towards {station}',
          }}
        >
          <ArrivalServiceHeading timing={eastbound} />
        </IntlProvider>,
      );
      expect(html).toContain(`>${name}</p>`);
      expect(html).toContain(
        `${locale === 'zh-Hans' ? '开往' : 'towards '}<a href="/stations"`,
      );
    }
  });

  it('keeps branch names in report headings for shared service groups', () => {
    const first = {
      ...timing,
      serviceName: { ...timing.serviceName, 'en-SG': 'Branch A' },
      serviceGroupId: 'group',
      serviceGroupName: { ...timing.serviceName, 'en-SG': 'Shared group' },
    };
    const second = {
      ...timing,
      serviceId: 'branch-b',
      serviceName: { ...timing.serviceName, 'en-SG': 'Branch B' },
      serviceGroupId: 'group',
      serviceGroupName: first.serviceGroupName,
    };
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ArrivalServiceHeading
          showDirection={false}
          timing={first}
          additionalTimings={[second]}
        />
      </IntlProvider>,
    );
    expect(html).toContain('Branch A');
    expect(html).toContain('Branch B');
    expect(html).not.toContain('Shared group');
  });

  it('localizes shared service-group headings and preserves mixed-group names', () => {
    const first = {
      ...timing,
      serviceName: { ...timing.serviceName, 'en-SG': 'Branch A' },
      serviceGroupId: 'group-a',
      serviceGroupName: {
        ...timing.serviceName,
        'en-SG': 'Shared group',
        'zh-Hans': '共用服务组',
      },
    };
    const second = {
      ...timing,
      serviceId: 'branch-b',
      serviceName: { ...timing.serviceName, 'en-SG': 'Branch B' },
      serviceGroupId: 'group-a',
      serviceGroupName: first.serviceGroupName,
    };
    const renderHeading = (locale: string, entries: (typeof second)[]) =>
      renderToStaticMarkup(
        <IntlProvider
          locale={locale}
          defaultLocale="en-SG"
          messages={{
            'station.arrivals.towards':
              locale === 'zh-Hans' ? '开往{station}' : 'Towards {station}',
          }}
        >
          <ArrivalServiceHeading
            timing={entries[0]}
            additionalTimings={entries.slice(1)}
          />
        </IntlProvider>,
      );

    expect(renderHeading('en-SG', [first, second])).toContain('Shared group');
    expect(renderHeading('zh-Hans', [first, second])).toContain('共用服务组');
    expect(
      renderHeading('en-SG', [
        first,
        { ...second, serviceGroupId: 'group-b' },
      ]).replace(/<[^>]*>/g, ''),
    ).toContain('Branch A / Branch B');
  });

  it('lets the Tamil direction translation place the station before “towards”', () => {
    const html = renderToStaticMarkup(
      <IntlProvider
        locale="ta"
        defaultLocale="en-SG"
        messages={{ 'station.arrivals.towards': '{station} நோக்கி' }}
      >
        <ArrivalServiceHeading timing={timing} />
      </IntlProvider>,
    );
    expect(html.replace(/<[^>]*>/g, '')).toContain('Destination நோக்கி');
  });

  it('keeps distinct non-loop waypoints visible when services share a destination', () => {
    const first = {
      ...timing,
      viaStationId: 'via-a',
      viaStationName: { ...display.destinationName, 'en-SG': 'Waypoint A' },
    };
    const second = {
      ...timing,
      serviceId: 'other-service',
      serviceName: { ...timing.serviceName, 'en-SG': 'Other service' },
      viaStationId: 'via-b',
      viaStationName: { ...display.destinationName, 'en-SG': 'Waypoint B' },
    };
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ArrivalServiceHeading timing={first} additionalTimings={[second]} />
      </IntlProvider>,
    );
    const text = html.replace(/<[^>]*>/g, '');
    expect(text).toContain('Service / Other service');
    expect(text).toContain('via Waypoint A via Waypoint B');
    expect(html.match(/data-separator="slash"/g)).toHaveLength(1);
    expect(html).not.toContain('data-separator="dot"');
    expect(text.match(/Towards/g)).toHaveLength(1);
    expect(html).toContain(
      'via <a href="/stations" data-station-id="via-a">Waypoint A</a>',
    );
    expect(html).toContain(
      'via <a href="/stations" data-station-id="via-b">Waypoint B</a>',
    );
  });

  it('explains the A/B loop directions on platform 2 while platform 1 keeps the shared destination', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const stationName = (value: string) => ({
      'en-SG': value,
      'zh-Hans': null,
      ms: null,
      ta: null,
    });
    const branches = [
      {
        serviceId: 'BPLRT_A',
        name: 'Service A',
        viaId: 'SNJ',
        viaName: 'Senja',
      },
      {
        serviceId: 'BPLRT_B',
        name: 'Service B',
        viaId: 'PTR',
        viaName: 'Petir',
      },
    ].map((service) => ({
      ...timing,
      lineId: 'BPLRT',
      serviceId: service.serviceId,
      serviceName: stationName(service.name),
      destinationStationId: 'CCK',
      destinationName: stationName('Choa Chu Kang'),
      isLoop: true as const,
      loopVisits: [
        {
          nextStopStationId: service.viaId,
          viaStationId: service.viaId,
          viaStationName: stationName(service.viaName),
        },
        { nextStopStationId: 'PNX' },
      ],
    }));
    const states: ArrivalStates = Object.fromEntries(
      branches.map((branch) => [
        arrivalBranchKey(
          branch.lineId,
          branch.serviceId,
          branch.destinationStationId,
        ),
        {
          status: 'ready',
          data: {
            ...scheduled,
            scope: {
              ...scheduled.scope,
              stationId: 'BKP',
              lineId: branch.lineId,
              serviceId: branch.serviceId,
              destinationStationId: 'CCK',
            },
            timings: scheduled.timings.map((platform, index) => ({
              ...platform,
              departures: platform.departures.map((departure) => ({
                ...departure,
                stopSequence: index === 0 ? '14' : '6',
              })),
              platforms: [
                { id: `BKP_BPLRT_${index + 1}`, label: String(index + 1) },
              ],
            })),
          },
        },
      ]),
    );
    const groups = groupArrivalSummaries(branches, states, null);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.length)).toEqual([2, 2]);
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        {groups.map(([first, ...sharedArrivals]) => (
          <ServiceArrivalSummary
            {...first}
            sharedArrivals={sharedArrivals}
            key={JSON.stringify(first.arrivalState?.data)}
            lineColor="#748477"
            now={null}
          />
        ))}
      </IntlProvider>,
    );
    expect(html.match(/Towards <a/g)).toHaveLength(2);
    expect(html).toContain(
      'via <a href="/stations" data-station-id="SNJ">Senja</a>',
    );
    expect(html).toContain(
      'via <a href="/stations" data-station-id="PTR">Petir</a>',
    );
    expect(
      html.match(/<span class="me-1 inline-flex align-middle"><svg/g),
    ).toHaveLength(6);
    expect(
      html.match(/<span class="me-1 inline-flex align-middle"><svg/g),
    ).toHaveLength(6);
    // The exact platform-2 label must include the shared terminus, even though
    // its API request uses loop=true for the complete out-and-back journey.
    expect(html.replace(/<[^>]*>/g, '')).toContain('via Senja');
    expect(html.replace(/<[^>]*>/g, '')).toContain('via Petir');
    const platform2 = groups[1][0].arrivalState?.data;
    if (platform2?.source !== 'scheduled') throw new Error('fixture');
    const alternatives = {
      ...states,
      [arrivalBranchKey(branches[0].lineId, branches[0].serviceId, 'CCK')]: {
        status: 'ready' as const,
        data: {
          ...platform2,
          timings: platform2.timings.map((item) => ({
            ...item,
            platforms: [
              { id: 'BKP_BPLRT_1', label: '1' },
              { id: 'BKP_BPLRT_2', label: '2' },
            ],
          })),
        },
      },
    };
    expect(
      groupArrivalSummaries([branches[0]], alternatives, null)[0][0]
        .arrivalTiming.viaStationId,
    ).toBeUndefined();
  });

  it.each([
    {
      stationId: 'SHV',
      nextStop: 'KTH',
      returnNextStop: 'CCK',
      returnNextStopName: 'Choa Chu Kang',
      outboundSequence: '2',
      returnSequence: '18',
    },
    {
      stationId: 'KTH',
      nextStop: 'TKW',
      returnNextStop: 'SHV',
      returnNextStopName: 'South View',
      outboundSequence: '3',
      returnSequence: '17',
    },
    {
      stationId: 'TKW',
      nextStop: 'PNX',
      returnNextStop: 'KTH',
      returnNextStopName: 'Keat Hong',
      outboundSequence: '4',
      returnSequence: '16',
    },
    {
      stationId: 'PNX',
      nextStop: 'BKP',
      returnNextStop: 'TKW',
      returnNextStopName: 'Teck Whye',
      outboundSequence: '5',
      returnSequence: '15',
    },
  ])(
    'uses scheduled platform visits for $stationId directions',
    ({
      stationId,
      nextStop,
      returnNextStop,
      returnNextStopName,
      outboundSequence,
      returnSequence,
    }) => {
      if (scheduled.source !== 'scheduled') throw new Error('fixture');
      const stationName = (value: string) => ({
        ...display.destinationName,
        'en-SG': value,
      });
      const branches = [
        {
          serviceId: 'BPLRT_A',
          name: 'Service A',
          viaId: 'SNJ',
          viaName: 'Senja',
        },
        {
          serviceId: 'BPLRT_B',
          name: 'Service B',
          viaId: 'PTR',
          viaName: 'Petir',
        },
      ].map((service) => ({
        ...timing,
        lineId: 'BPLRT',
        serviceId: service.serviceId,
        serviceName: stationName(service.name),
        destinationStationId: 'CCK',
        destinationName: stationName('Choa Chu Kang'),
        isLoop: true as const,
        loopVisits: [
          {
            nextStopStationId: nextStop,
            viaStationId: service.viaId,
            viaStationName: stationName(service.viaName),
          },
          {
            nextStopStationId: returnNextStop,
            nextStopStationName: stationName(returnNextStopName),
          },
        ],
      }));
      const states: ArrivalStates = Object.fromEntries(
        branches.map((branch) => [
          arrivalBranchKey(branch.lineId, branch.serviceId, 'CCK'),
          {
            status: 'ready',
            data: {
              ...scheduled,
              scope: {
                stationId,
                lineId: 'BPLRT',
                serviceId: branch.serviceId,
                destinationStationId: 'CCK',
              },
              timings: scheduled.timings.map((platform, index) => ({
                ...platform,
                departures: platform.departures.map((departure) => ({
                  ...departure,
                  stopSequence: index === 0 ? returnSequence : outboundSequence,
                })),
                platforms: [
                  {
                    id: `${stationId}_BPLRT_${index + 1}`,
                    label: String(index + 1),
                  },
                ],
              })),
            },
          },
        ]),
      );
      const groups = groupArrivalSummaries(branches, states, null);
      expect(groups.map((group) => group.length)).toEqual([2, 2]);
      const renderGroup = (index: number) => {
        const [first, ...sharedArrivals] = groups[index];
        return renderToStaticMarkup(
          <IntlProvider locale="en-SG" defaultLocale="en-SG">
            <ServiceArrivalSummary
              {...first}
              sharedArrivals={sharedArrivals}
              lineColor="#748477"
              now={null}
            />
          </IntlProvider>,
        );
      };
      const platform1 = renderGroup(0);
      if (stationId === 'SHV') {
        expect(platform1).toContain(
          'Towards <a href="/stations" data-station-id="CCK">Choa Chu Kang</a>',
        );
        expect(platform1).toContain('(next station)');
        expect(platform1).not.toContain('data-slot="icon"');
      } else {
        expect(platform1).not.toContain('via <span');
        expect(platform1).toContain(
          `next station <a href="/stations" data-station-id="${returnNextStop}">${returnNextStopName}</a>`,
        );
        expect(platform1).toContain('data-slot="icon"');
      }
      const platform2 = renderGroup(1);
      expect(platform2).toContain(
        'via <a href="/stations" data-station-id="SNJ">Senja',
      );
      expect(platform2).toContain(
        'via <a href="/stations" data-station-id="PTR">Petir',
      );
      expect(platform2).toContain('data-slot="icon"');
    },
  );

  it('keeps report popup triggers on the right rows when platforms expire and shared groups split', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const otherTiming = { ...timing, serviceId: 'other-service' };
    const states: ArrivalStates = {
      [key]: {
        status: 'ready',
        data: {
          ...scheduled,
          timings: scheduled.timings.map((platform) => ({
            ...platform,
            departures: platform.departures.slice(0, 1),
          })),
        },
      },
      [arrivalBranchKey(
        timing.lineId,
        otherTiming.serviceId,
        timing.destinationStationId,
      )]: {
        status: 'ready',
        data: {
          ...scheduled,
          scope: { ...scheduled.scope, serviceId: otherTiming.serviceId },
          timings: [
            {
              ...scheduled.timings[0],
              departures: [scheduled.timings[0].departures[1]],
            },
          ],
        },
      },
    };
    const render = (now: number) =>
      renderToStaticMarkup(
        <IntlProvider locale="en-SG" defaultLocale="en-SG">
          <ArrivalReports
            stationId={scheduled.scope.stationId}
            timings={[timing, otherTiming]}
            states={states}
            onArrivalReported={async () => {}}
          >
            <ul>
              {groupArrivalSummaries([timing, otherTiming], states, now).map(
                ([first, ...sharedArrivals]) => (
                  <ServiceArrivalSummary
                    {...first}
                    sharedArrivals={sharedArrivals}
                    key={JSON.stringify(first.arrivalState?.data)}
                    lineColor="#748477"
                    now={now}
                  />
                ),
              )}
            </ul>
          </ArrivalReports>
        </IntlProvider>,
      );
    const before = render(Date.parse('2026-10-24T16:09:00Z'));
    const after = render(Date.parse('2026-10-24T16:10:15Z'));
    for (const html of [before, after]) {
      expect(html).not.toContain('At this station?');
    }
    expect(before.match(/aria-label="Report an arrival"/g)).toHaveLength(1);
    expect(after.match(/aria-label="Report an arrival"/g)).toHaveLength(2);
    expect(before.match(/aria-haspopup="dialog"/g)).toHaveLength(1);
    expect(after.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
  });

  it('preserves separate trips within one service when they share a time slot', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const platform = scheduled.timings[0];
    const firstDeparture = platform.departures[0];
    const members = [timing.serviceId, 'other-service'].map((serviceId) => ({
      arrivalTiming: { ...timing, serviceId },
      arrivalState: {
        status: 'ready' as const,
        data: {
          ...scheduled,
          scope: { ...scheduled.scope, serviceId },
          timings: [
            {
              ...platform,
              departures:
                serviceId === timing.serviceId
                  ? [
                      firstDeparture,
                      {
                        ...firstDeparture,
                        providerTripId: 'second-simultaneous-trip',
                      },
                    ]
                  : [firstDeparture],
            },
          ],
        },
      },
    }));
    const combined = sharedArrivalDisplay(members);
    expect(combined?.data.timings[0].departures).toHaveLength(2);
    expect(members[0].arrivalState.data.timings[0].departures).toHaveLength(2);
  });

  it('renders matching A/B schedules once per platform while retaining both services and report scopes', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const serviceA = {
      ...timing,
      serviceName: { ...timing.serviceName, 'en-SG': 'Service A' },
    };
    const serviceB = {
      ...timing,
      serviceId: 'service-b',
      serviceName: { ...timing.serviceName, 'en-SG': 'Service B' },
    };
    const secondSchedule = {
      ...scheduled,
      scope: { ...scheduled.scope, serviceId: serviceB.serviceId },
      timings: scheduled.timings.map((timing) => ({
        ...timing,
        departures: timing.departures.map((departure) => ({
          ...departure,
          providerTripId: `different-${departure.providerTripId}`,
        })),
      })),
      recentCrowdArrival,
    };
    const states: ArrivalStates = {
      [key]: { data: scheduled, status: 'ready' },
      [arrivalBranchKey(
        timing.lineId,
        serviceB.serviceId,
        timing.destinationStationId,
      )]: {
        data: secondSchedule,
        status: 'ready',
      },
    };
    const groups = groupArrivalSummaries([serviceA, serviceB], states, null);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveLength(2);
    expect(groups[0][1].arrivalState?.data?.scope.serviceId).toBe(
      serviceB.serviceId,
    );
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ArrivalReports
          stationId={scheduled.scope.stationId}
          timings={[serviceA, serviceB]}
          states={states}
          onArrivalReported={async () => {}}
        >
          {groups.map(([first, ...sharedArrivals]) => (
            <ServiceArrivalSummary
              {...first}
              sharedArrivals={sharedArrivals}
              key={JSON.stringify(first.arrivalState?.data)}
              lineColor="#748477"
              now={Date.parse('2026-10-24T16:08:30Z')}
            />
          ))}
        </ArrivalReports>
      </IntlProvider>,
    );
    expect(
      html.match(/<span class="me-1 inline-flex align-middle"><svg/g),
    ).toHaveLength(4);
    expect(
      html.match(/<span class="me-1 inline-flex align-middle"><svg/g),
    ).toHaveLength(4);
    expect(html.match(/>12 <span/g)).toHaveLength(1);
    expect(html.match(/aria-label="Report an arrival"/g)).toHaveLength(1);
    expect(html).toContain('Service B');
    expect(html).toContain('Rider-reported arrival');
    expect(html).not.toContain('At this station?');

    for (const [changed, expectedCount] of [
      [
        {
          ...secondSchedule,
          coverage: { ...secondSchedule.coverage, complete: false },
        },
        4,
      ],
      [
        {
          ...secondSchedule,
          timings: secondSchedule.timings.map((item) => ({
            ...item,
            platforms: item.platforms.map((platform) => ({
              ...platform,
              id: `other-${platform.id}`,
            })),
          })),
        },
        4,
      ],
      [
        {
          ...secondSchedule,
          timings: secondSchedule.timings.map((item) => ({
            ...item,
            departures: item.departures.map((departure) => ({
              ...departure,
              time: '2026-10-24T16:25:00Z',
            })),
          })),
        },
        2,
      ],
      [
        {
          ...secondSchedule,
          timings: secondSchedule.timings.map((item, index) =>
            index === 0
              ? item
              : {
                  ...item,
                  departures: item.departures.map((departure) => ({
                    ...departure,
                    time: '2026-10-24T16:25:00Z',
                  })),
                },
          ),
        },
        2,
      ],
    ] as const) {
      expect(
        groupArrivalSummaries(
          [serviceA, serviceB],
          {
            ...states,
            [arrivalBranchKey(
              timing.lineId,
              serviceB.serviceId,
              timing.destinationStationId,
            )]: {
              data: changed,
              status: 'ready',
            },
          },
          null,
        ),
      ).toHaveLength(expectedCount);
    }
    expect(
      groupArrivalSummaries(
        [serviceA, { ...serviceB, viaStationId: 'other-direction' }],
        states,
        null,
      ),
    ).toHaveLength(2);

    const mixedGroups = groupArrivalSummaries(
      [serviceA, serviceB],
      {
        ...states,
        [arrivalBranchKey(
          timing.lineId,
          serviceB.serviceId,
          timing.destinationStationId,
        )]: {
          status: 'ready',
          data: {
            ...secondSchedule,
            timings: secondSchedule.timings.map((item) => ({
              ...item,
              departures: item.departures.map((departure, index) =>
                index === 2
                  ? { ...departure, time: '2026-10-24T16:25:00Z' }
                  : departure,
              ),
            })),
          },
        },
      },
      null,
    );
    expect(mixedGroups).toHaveLength(2);
    const mixed = sharedArrivalDisplay(mixedGroups[0]);
    const slots = mixed?.data.timings[0].departures;
    expect(slots?.map(({ time }) => time)).toEqual([
      '2026-10-24T16:10:00Z',
      '2026-10-24T16:15:00Z',
      '2026-10-24T16:20:00Z',
      '2026-10-24T16:25:00Z',
    ]);
    expect(
      slots?.map((departure) =>
        mixed?.departureServices
          ?.get(departure)
          ?.map(({ serviceId }) => serviceId),
      ),
    ).toEqual([
      [timing.serviceId, serviceB.serviceId],
      [timing.serviceId, serviceB.serviceId],
      [timing.serviceId],
      [serviceB.serviceId],
    ]);
  });

  it('renders a separate platform row for each next station', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const first = { ...timing, nextStopStationId: 'next-a' };
    const second = {
      ...timing,
      serviceId: 'service-b',
      nextStopStationId: 'next-b',
    };
    const singlePlatformSchedule = {
      ...scheduled,
      timings: [scheduled.timings[0]],
    };
    const secondSchedule = {
      ...singlePlatformSchedule,
      scope: { ...scheduled.scope, serviceId: second.serviceId },
    };
    const states: ArrivalStates = {
      [key]: { data: singlePlatformSchedule, status: 'ready' },
      [arrivalBranchKey(
        second.lineId,
        second.serviceId,
        second.destinationStationId,
      )]: { data: secondSchedule, status: 'ready' },
    };

    const rows = buildStationArrivalRows([first, second], states, null);

    expect(rows.map(({ nextStopStationId }) => nextStopStationId)).toEqual([
      'next-a',
      'next-b',
    ]);
    expect(rows.map(({ platformLabels }) => platformLabels)).toEqual([
      first.platformLabels,
      second.platformLabels,
    ]);
    expect(
      rows.map(({ scheduledPlatformIds }) => scheduledPlatformIds),
    ).toEqual([
      ['a', 'b'],
      ['a', 'b'],
    ]);
    expect(rows.map(({ members }) => members)).toHaveLength(2);
    expect(rows.every(({ members }) => members.length === 1)).toBe(true);
  });

  it('preserves scheduled platform identity across rows with the same next station', () => {
    const states: ArrivalStates = {
      [key]: { data: scheduled, status: 'ready' },
    };

    const rows = buildStationArrivalRows([timing, timing], states, null);

    expect(rows.map(({ nextStopStationId }) => nextStopStationId)).toEqual([
      undefined,
      undefined,
    ]);
    expect(
      rows.map(({ scheduledPlatformIds }) => scheduledPlatformIds),
    ).toEqual([['a', 'b'], ['c']]);
  });

  it('pairs shared-platform destinations with timing markers', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const stationName = (value: string) => ({
      ...display.destinationName,
      'en-SG': value,
    });
    const branches = [
      {
        ...timing,
        lineId: 'EWL',
        serviceId: 'EWL_MAIN_W_JKN',
        serviceName: stationName('Main Branch (Westbound to Joo Koon)'),
        destinationStationId: 'JKN',
        destinationName: stationName('Joo Koon'),
        platformLabels: ['B'],
      },
      {
        ...timing,
        lineId: 'EWL',
        serviceId: 'EWL_MAIN_W',
        serviceName: stationName('Westbound'),
        destinationStationId: 'TUL',
        destinationName: stationName('Tuas Link'),
        platformLabels: ['B'],
      },
    ];
    const firstDeparture = scheduled.timings[0].departures[0];
    const states: ArrivalStates = Object.fromEntries(
      branches.map((branch, index) => [
        arrivalBranchKey(
          branch.lineId,
          branch.serviceId,
          branch.destinationStationId,
        ),
        {
          status: 'ready',
          data: {
            ...scheduled,
            scope: {
              ...scheduled.scope,
              lineId: branch.lineId,
              serviceId: branch.serviceId,
              destinationStationId: branch.destinationStationId,
            },
            timings: [
              {
                ...scheduled.timings[0],
                platforms: [{ id: 'ewl-platform-b', label: 'B' }],
                departures: (index === 0
                  ? ['2026-10-24T16:10:00Z', '2026-10-24T16:20:00Z']
                  : ['2026-10-24T16:10:00Z', '2026-10-24T16:15:00Z']
                ).map((time, departureIndex) => ({
                  ...firstDeparture,
                  time,
                  providerTripId: `${branch.serviceId}-${departureIndex}`,
                })),
              },
            ],
          },
        },
      ]),
    );
    const groups = groupArrivalSummaries(branches, states, null);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(2);
    expect(
      sharedArrivalDisplay(groups[0])?.data.timings[0].departures,
    ).toHaveLength(4);
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ArrivalReports
          stationId={scheduled.scope.stationId}
          timings={branches}
          states={states}
          onArrivalReported={async () => {}}
        >
          <ServiceArrivalSummary
            {...groups[0][0]}
            sharedArrivals={groups[0].slice(1)}
            lineColor="#009a44"
            now={Date.parse('2026-10-24T16:08:30Z')}
          />
        </ArrivalReports>
      </IntlProvider>,
    );
    expect(html).toContain('Main Branch (Westbound to Joo Koon)');
    expect(html).toContain('Westbound');
    const text = html.replace(/<[^>]*>/g, '');
    expect(text).toContain('Main Branch (Westbound to Joo Koon) / Westbound');
    expect(text).toContain('Joo Koon Tuas Link');
    expect(html.match(/data-separator="slash"/g)).toHaveLength(1);
    expect(html).toContain('Towards');
    expect(html).toContain('data-station-id="JKN">Joo Koon');
    expect(html).toContain('data-station-id="TUL">Tuas Link');
    expect(html.match(/aria-label="Report an arrival"/g)).toHaveLength(1);
    expect(html.match(/<li>/g)).toHaveLength(1);
    const throughKey = arrivalBranchKey('EWL', 'EWL_MAIN_W', 'TUL');
    const throughState = states[throughKey];
    if (throughState.data?.source !== 'scheduled') throw new Error('fixture');
    const differentPlatform: ArrivalStates = {
      ...states,
      [throughKey]: {
        ...throughState,
        data: {
          ...throughState.data,
          timings: [
            {
              ...throughState.data.timings[0],
              platforms: [{ id: 'ewl-platform-a', label: 'A' }],
            },
          ],
        },
      },
    };
    expect(
      groupArrivalSummaries(branches, differentPlatform, null),
    ).toHaveLength(2);
  });

  it('uses the final destination when a loop has no unambiguous branch-wide via', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ServiceArrivalSummary
          arrivalTiming={{
            ...timing,
            isLoop: true,
            serviceName: { ...timing.serviceName, 'en-SG': 'Service A' },
            destinationStationId: 'CCK',
            destinationName: {
              'en-SG': 'Choa Chu Kang',
              'zh-Hans': null,
              ms: null,
              ta: null,
            },
          }}
          arrivalState={{ data: scheduled, status: 'ready' }}
          lineColor="#748477"
          now={null}
        />
      </IntlProvider>,
    );
    // Both platform groups keep their departures, without borrowing the
    // outbound visit's direction for the return visit.
    expect(html.match(/Towards <a/g)).toHaveLength(2);
    expect(html).not.toContain('via ');
    expect(html.match(/<time/g)).toHaveLength(4);
  });

  it('shows the next three departures per platform group as read-only times', () => {
    const html = renderRow(scheduled);
    expect(html).not.toContain('data-slot="icon"');
    expect(html).toMatch(/>2 <span[^>]*>mins<\/span>/);
    expect(html).toMatch(
      /class="sr-only">then<\/span>.*≈.*7 <span[^>]*>mins<\/span>/,
    );
    expect(html).toMatch(/>2 <span class="sr-only">mins<\/span>/);
    expect(html).toMatch(/>7 <span class="sr-only">mins<\/span>/);
    expect(html).toMatch(/>12 <span class="(?!sr-only)[^"]+">mins<\/span>/);
    expect(html).not.toContain('aria-expanded');
    expect(html).not.toContain('Scheduled times');
    expect(html).toContain('Approximate scheduled');
    expect(html).toMatch(
      />Service<\/p><p[^>]*>Towards <a href="\/stations" data-station-id="[^"]+">Destination<\/a>/,
    );
    expect(html).not.toContain('D1');
    expect(html).toContain('Alternative platforms for the same train');
    expect(html).not.toContain('Dataset licence');
    expect(html).not.toContain('<ol');
    expect(html).not.toContain('<time');
    expect(html).not.toContain('Frequency estimate');
    expect(html).not.toContain('Help improve');
    expect(html).not.toContain(departure.manifestSha256);
    expect(html).not.toContain(departure.providerTripId);
  });

  it('limits each platform group to three upcoming departures', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const html = renderRow({
      ...scheduled,
      timings: scheduled.timings.map((timing, index) =>
        index === 0
          ? {
              ...timing,
              departures: [
                ...timing.departures,
                {
                  ...timing.departures[0],
                  time: '2026-10-24T16:25:00Z',
                  stopSequence: '005',
                },
              ],
            }
          : timing,
      ),
    });
    expect(html).toMatch(/>12 <span[^>]*>mins<\/span>/);
    expect(html).not.toMatch(/>17 <span[^>]*>mins<\/span>/);
  });

  it('labels stale clock times and advances past elapsed departures in fresh responses', () => {
    const stale = renderRow(scheduled, 'error');
    expect(stale).toContain('Showing the last known response');
    expect(stale).not.toMatch(/>2 <span[^>]*>mins<\/span>/);
    expect(stale).not.toContain('>7 min<');
    expect(stale.match(/<time/g)).toHaveLength(4);
    expect(stale).toContain('>Scheduled</p>');
    expect(stale).toContain('12:10 am');
    expect(stale).toContain('12:20 am');
    const elapsed = renderRow(
      scheduled,
      'ready',
      Date.parse('2026-10-24T16:10:15Z'),
    );
    expect(elapsed.replace(/<[^>]*>/g, '')).not.toMatch(/\b0 mins\b/);
    expect(elapsed).toMatch(/≈.*5 <span[^>]*>mins<\/span>/);
    expect(elapsed).toMatch(
      /class="sr-only">then<\/span>.*10 <span[^>]*>mins<\/span>/,
    );
    expect(elapsed).not.toContain('<time');
    expect(elapsed).not.toContain('12:10 am');
  });

  it('advances at the scheduled instant and keeps the next three upcoming departures', () => {
    const html = renderRow(
      scheduled,
      'ready',
      Date.parse('2026-10-24T16:10:00Z'),
    );
    expect(html).toMatch(/≈.*5 <span[^>]*>mins<\/span>/);
    expect(html).toMatch(
      /class="sr-only">then<\/span>.*10 <span[^>]*>mins<\/span>/,
    );
    expect(html).not.toContain('<time');
    expect(html.replace(/<[^>]*>/g, '')).not.toMatch(/\b0 mins\b/);
  });

  it('shows a neutral empty state when every returned departure has passed', () => {
    const html = renderRow(
      scheduled,
      'ready',
      Date.parse('2026-10-24T16:20:01Z'),
      async () => {},
    );
    expect(html).toContain('No upcoming times');
    expect(html).not.toContain('None in the next hour');
    expect(html).not.toContain('<time');
    expect(html).toContain('Report an arrival');
  });

  it('keeps the one-hour boundary in minutes', () => {
    const html = renderRow(
      scheduled,
      'ready',
      Date.parse('2026-10-24T15:10:00Z'),
    );
    expect(html).toMatch(/>60 <span[^>]*>mins<\/span>/);
    expect(html).not.toContain('1h 0m');
  });

  it('shows recent reports separately from the timetable and expires them on the client', () => {
    const recent = { ...scheduled, recentCrowdArrival };
    const html = renderRow(recent, 'ready', undefined, async () => {});
    expect(html).toContain('Rider-reported arrival');
    expect(html).toMatch(/>2 <span[^>]*>mins<\/span>/);
    expect(html).toContain('Report an arrival');
    const expired = renderRow(
      recent,
      'ready',
      Date.parse(recent.recentCrowdArrival.expiresAt),
    );
    expect(expired).not.toContain('Rider-reported arrival');
  });

  it('offers one report popup next to the timings across platform groups', () => {
    const html = renderRow(scheduled, 'ready', undefined, async () => {});
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(1);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Report an arrival"');
    expect(html).toContain('>Report</button>');
    expect(html).not.toContain('At this station?');
    const report = html.indexOf('aria-label="Report an arrival"');
    expect(report).toBeGreaterThan(html.indexOf('>then</span>'));
    expect(html).not.toContain('<section');
  });

  it('offers an accessible minute stepper across the reportable range', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <CrowdArrivalReport
          scope={scheduled.scope}
          onSubmitted={async () => {}}
        />
      </IntlProvider>,
    );
    expect(html.match(/<button/g)).toHaveLength(3);
    expect(html).toContain('aria-label="Decrease minutes"');
    expect(html).toContain('aria-label="Increase minutes"');
    expect(html).toContain('Minutes away (0–30)');
    expect(html).toContain('min="0"');
    expect(html).toContain('max="30"');
    expect(html).toContain('step="1"');
    expect(html).toContain('value="0"');
    expect(html).toContain('Send report');
  });

  it('keeps empty, partial, unavailable and stale responses distinct without SSR estimates', () => {
    if (scheduled.source !== 'scheduled') {
      throw new Error('fixture');
    }
    const empty = { ...scheduled, timings: [] };
    const html = renderRow(empty);
    expect(html).toContain('None in the next hour');
    expect(html).not.toContain('<details');
    expect(html).not.toContain('Service ended');
    expect(html).not.toContain('Frequency estimate');
    const partial = {
      ...empty,
      reason: 'incomplete' as const,
      coverage: {
        ...empty.coverage,
        complete: false,
        untimedDepartureCount: 2,
      },
    };
    const unavailable = {
      ...empty,
      source: 'unavailable' as const,
      reason: 'timetable-unavailable' as const,
    };
    const onArrivalReported = async () => {};
    for (const [data, message, canReport] of [
      [empty, 'None in the next hour', false],
      [partial, 'Timetable unavailable', true],
      [unavailable, 'Timetable unavailable', true],
    ] as const) {
      const row = renderRow(data, 'ready', undefined, onArrivalReported);
      expect(row).toContain(message);
      expect(row).not.toContain('>—</span>');
      expect(row.includes('Report an arrival')).toBe(canReport);
      const withReport = renderRow({ ...data, recentCrowdArrival });
      expect(withReport).toContain(message);
      expect(withReport).toContain('Rider-reported arrival');
      expect(withReport).not.toContain('Frequency estimate');
    }
    const partialWithTimes = renderRow({
      ...partial,
      timings: scheduled.timings,
    });
    expect(partialWithTimes).not.toContain('Incomplete timetable');
    expect(partialWithTimes).toMatch(/>2 <span[^>]*>mins<\/span>/);
    expect(partialWithTimes).not.toContain('Timetable unavailable');
    expect(renderRow(empty, 'error')).toContain(
      'Showing the last known response',
    );
    const failed = renderRow(null, 'error');
    expect(failed).toContain('Couldn’t load timetable');
    expect(failed).not.toContain('Timetable unavailable');
  });

  it.each(['ready', 'loading', 'error'] as const)(
    'does not describe expired empty results as the next hour while %s',
    (status) => {
      if (scheduled.source !== 'scheduled') throw new Error('fixture');
      const emptyGroup = {
        ...scheduled.timings[0],
        platforms: [{ id: 'empty', label: 'D' }],
        departures: [],
      };
      for (const timings of [[], [...scheduled.timings, emptyGroup]]) {
        const html = renderRow(
          { ...scheduled, timings },
          status,
          Date.parse(scheduled.window.endInstant),
        );
        expect(html).not.toContain('None in the next hour');
        expect(html).toContain('Timetable unavailable');
      }
    },
  );

  it('accepts fresh empty responses ahead of the sampled clock while rejecting expired or stale results', () => {
    if (scheduled.source !== 'scheduled') throw new Error('fixture');
    const empty = { ...scheduled, timings: [] };
    const start = Date.parse(empty.window.startInstant);
    const end = Date.parse(empty.window.endInstant);
    for (const now of [start - 15_000, start - 1, start, end - 1]) {
      expect(renderRow(empty, 'ready', now)).toContain('None in the next hour');
    }
    for (const now of [null, end, end + 60_000]) {
      const html = renderRow(empty, 'ready', now);
      expect(html).not.toContain('None in the next hour');
      expect(html).toContain('Timetable unavailable');
    }
    const stale = renderRow(empty, 'error', start);
    expect(stale).not.toContain('None in the next hour');
    expect(stale).toContain('Timetable unavailable');
    expect(stale).toContain('Showing the last known response');
  });

  it('combines line facts, service directions and exits without repeating a visible station code', () => {
    const currentMembership = {
      lineId: 'EWL',
      code: 'EW21',
      structureType: 'elevated' as const,
      startedAt: '1988-03-12',
      branchId: 'EWL_MAIN_E',
      sequenceOrder: 1,
    };
    const oldMembership = {
      ...currentMembership,
      lineId: 'CCL',
      code: 'CC22',
      endedAt: '2011-10-08',
    };
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <StationGuide
          arrivalLines={[
            {
              lineId: 'EWL',
              arrivalTimings: [
                { ...timing, lineId: 'EWL', serviceId: 'EWL_MAIN_E' },
              ],
            },
          ]}
          exits={[{ id: 1, label: 'A' }]}
          lineColors={{ EWL: '#006945', CCL: '#8a5000' }}
          lineNames={{ EWL: 'East–West Line', CCL: 'Circle Line' }}
          memberships={[currentMembership, oldMembership]}
          referenceAt="2026-10-24T12:00:00+08:00"
          stationId={scheduled.scope.stationId}
          visibleMemberships={[currentMembership]}
        />
      </IntlProvider>,
    );
    expect(html).toMatch(
      /East–West Line.*Opened.*12 Mar 1988.*Service.*Towards .*Destination/,
    );
    expect(html).toMatch(/Circle Line.*CC22.*Closed.*8 Oct 2011/);
    expect(html).toContain('Exit A');
    expect(html).not.toContain('EW21');
  });

  it('lists each distinct credit once across service rows, including stale schedules', () => {
    if (scheduled.source !== 'scheduled' || !scheduled.attributions?.[0]) {
      throw new Error('Missing fixture attribution');
    }
    const [credit] = scheduled.attributions;
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <TimetableSources
          states={{
            east: { data: scheduled, status: 'ready' },
            west: {
              status: 'error',
              data: {
                ...scheduled,
                timings: [],
                attributions: [
                  credit,
                  { ...credit, retrievedAt: '2026-10-23T17:00:00Z' },
                  {
                    ...credit,
                    licenceUrl: 'https://example.com/other-licence',
                  },
                  { ...credit, retrievedAt: '2026-10-25T00:00:00Z' },
                  { ...credit, source: 'Another provider' },
                ],
              },
            },
          }}
        />
      </IntlProvider>,
    );
    expect(html).toContain('Timetable sources</summary>');
    expect(html).toContain(credit.source);
    expect(html).toContain('24 Oct 2026');
    expect(html).toContain('25 Oct 2026');
    expect(html).toContain('Another provider');
    expect(html).toContain('href="https://example.com/other-licence"');
    expect(html.match(/Dataset licence/g)).toHaveLength(4);
  });

  it('renders SSR/loading without an estimated time or calibration control', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ServiceArrivalSummary
          arrivalTiming={timing}
          lineColor="#123456"
          now={null}
        />
      </IntlProvider>,
    );
    expect(html).toContain('Checking timetable');
    expect(html).toMatch(/<output[^>]*>.*animate-spin.*Checking timetable/);
    expect(html).not.toContain('ring-inset');
    expect(html).not.toContain('estimate');
    expect(html).not.toContain('Help improve');
    expect(html).not.toContain('Service ended');
    expect(html).not.toContain('First train');
  });

  it('shows the refresh icon beside the heading, outside retained timings', () => {
    const html = renderRow(scheduled, 'loading');
    expect(html).toContain('Refreshing arrivals');
    expect(html).toContain('<output');
    expect(html.indexOf('<output')).toBeLessThan(html.indexOf('>2 <span'));
    expect(html.indexOf('</output>')).toBeLessThan(html.indexOf('ring-inset'));
    expect(html.match(/<output/g)).toHaveLength(1);
  });
});

describe('station guide refresh session', () => {
  it('requests departures by direction for a loop and renders its service name', async () => {
    const loopTiming = {
      ...timing,
      isLoop: true as const,
      serviceName: {
        ...timing.serviceName,
        'en-SG': 'Loop Service (Clockwise)',
      },
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response());
    const session = createArrivalRefresh(
      scheduled.scope.stationId,
      [{ lineId: timing.lineId, arrivalTimings: [loopTiming] }],
      () => {},
      fetcher,
    );
    await session.refresh();
    const url = new URL(String(fetcher.mock.calls[0][0]), 'http://localhost');
    expect(url.searchParams.get('loop')).toBe('true');
    expect(url.searchParams.get('destinationStationId')).toBe(
      timing.destinationStationId,
    );
    session.dispose();

    const html = renderToStaticMarkup(
      <IntlProvider locale="en-SG" defaultLocale="en-SG">
        <ServiceArrivalSummary
          arrivalTiming={{
            ...loopTiming,
            serviceId: 'CCL_LOOP_CW',
            viaStationId: 'via-station',
            viaStationName: display.destinationName,
          }}
          arrivalState={{ data: scheduled, status: 'ready' }}
          lineColor="#123456"
          now={null}
        />
      </IntlProvider>,
    );
    expect(html).toMatch(
      />Loop Service \(Clockwise\)<\/p><p[^>]*>Towards .*via <a href="\/stations" data-station-id="via-station">Destination<\/a>/,
    );
    expect(html).toMatch(
      /<a href="\/stations" data-station-id="[^"]+">Destination<\/a> via <a href="\/stations" data-station-id="via-station">Destination<\/a>/,
    );
    expect(html).not.toContain('D1');
    expect(html).toContain('12:10 am');
  });
  it('makes a fresh request after a report even when a poll was in flight', async () => {
    const pending = deferred();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async () => response());
    const session = createArrivalRefresh(
      scheduled.scope.stationId,
      lines,
      () => {},
      fetcher,
    );
    const poll = session.refresh();
    const refresh = session.refreshAfterReport();
    expect(fetcher).toHaveBeenCalledTimes(1);
    pending.resolve(response());
    await poll;
    await refresh;
    expect(fetcher).toHaveBeenCalledTimes(2);
    session.dispose();
  });

  it('deduplicates alternatives, bounds concurrency and joins interval refreshes', async () => {
    const pending = deferred();
    let states: ArrivalStates = {};
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      await pending.promise;
      const query = new URL(String(input), 'http://localhost').searchParams;
      return response({
        ...scheduled,
        scope: {
          ...scheduled.scope,
          serviceId: query.get('serviceId') ?? '',
        },
      });
    });
    const moreLines = [
      {
        ...lines[0],
        arrivalTimings: [
          ...lines[0].arrivalTimings,
          ...['other', 'third'].map((serviceId) => ({ ...timing, serviceId })),
        ],
      },
    ];
    const session = createArrivalRefresh(
      scheduled.scope.stationId,
      moreLines,
      (next) => {
        states = next;
      },
      fetcher,
    );
    const refresh = session.refresh();
    expect(session.refresh()).toBe(refresh);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toContain('/arrivals/v2?');
    expect(fetcher.mock.calls[0][0]).not.toContain('platformId');
    pending.resolve(response());
    await refresh;
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(Object.values(states).map(({ status }) => status)).toEqual([
      'ready',
      'ready',
      'ready',
    ]);
    session.dispose();
  });

  it('ignores disposed station work and retains explicitly stale schedules on refresh failure', async () => {
    const old = deferred();
    const newer = {
      ...scheduled,
      window: { ...scheduled.window, startInstant: '2026-10-24T01:00:00Z' },
    };
    let states: ArrivalStates = {};
    const fetcher = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(response(newer))
      .mockRejectedValueOnce(new Error('offline'));
    const update = vi.fn((next: ArrivalStates) => {
      states = next;
    });
    const session = createArrivalRefresh(
      scheduled.scope.stationId,
      lines,
      update,
      fetcher,
    );
    const first = session.refresh();
    session.dispose();
    const nextStationSession = createArrivalRefresh(
      scheduled.scope.stationId,
      lines,
      update,
      fetcher,
    );
    await nextStationSession.refresh();
    expect((fetcher.mock.calls[0][1]?.signal as AbortSignal).aborted).toBe(
      true,
    );
    old.resolve(response());
    await first;
    expect(states[key].data).toEqual(newer);
    await nextStationSession.refresh();
    expect(states[key]).toEqual({ data: newer, status: 'error' });
    const late = deferred();
    fetcher.mockReturnValueOnce(late.promise);
    const beforeNavigation = nextStationSession.refresh();
    nextStationSession.dispose();
    const calls = update.mock.calls.length;
    late.resolve(response());
    await beforeNavigation;
    expect(update).toHaveBeenCalledTimes(calls);
  });

  it('keeps HTTP failures, invalid payloads and scope mismatches out of authoritative state, and times out requests', async () => {
    let states: ArrivalStates = {};
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: {} }))
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          data: {
            ...scheduled,
            source: 'frequency',
            reason: 'coverage-gap',
            timing: { departures: [] },
          },
        }),
      )
      .mockResolvedValueOnce(
        response({
          ...scheduled,
          scope: { ...scheduled.scope, serviceId: 'wrong' },
        }),
      );
    const session = createArrivalRefresh(
      scheduled.scope.stationId,
      lines,
      (next) => {
        states = next;
      },
      fetcher,
    );
    for (let attempt = 0; attempt < 4; attempt++) {
      await session.refresh();
      expect(states[key]).toEqual({ data: null, status: 'error' });
    }
    vi.useFakeTimers();
    const late = deferred();
    fetcher.mockReturnValue(late.promise);
    const timed = session.refresh();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(states[key]).toEqual({ data: null, status: 'error' });
    late.resolve(response());
    await timed;
    expect(states[key].data).toBeNull();
    session.dispose();
  });
});
