<script module lang="ts">
  // último lote de plays confirmados que ya ha purgado las listas de '/stats/top-'.
  // Vive fuera del componente porque lo que se escapaba era lo que aterriza con la
  // página DESMONTADA: el enlace de un cambio de puesto de la sesión ("#9→#7") abría
  // /top con la lista cacheada de antes del play y enfocaba la fila en su puesto viejo
  let topSyncedSeq = 0;
  // esa purga, compartida: una carga que la relanza (cambio de pestaña o de rango a
  // mitad) tiene que esperarla igual o leería de IndexedDB la entrada de antes
  let topPurge: Promise<void> = Promise.resolve();
</script>

<script lang="ts">
  import { nextFrame, waitForElement } from '$lib/utils/dom';
  import { isAbortError } from '$lib/utils/errors';
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { TOP_PAGE_LIMIT } from '@sis/shared';
  import { goto, afterNavigate } from '$app/navigation';
  import { api, invalidateCache, createFetchController, getRankingMetric, getRankChangeLookback, type TopTrackItem, type TopArtistItem, type TopAlbumItem, type RankingMetric, type RankChangeLookback, type DateRangeParams, type AsOfParams } from '$lib/api';
  import { formatDuration, formatNumber, formatShortDate } from '$lib/utils/format';
  import { getQueryParam, setQueryParams } from '$lib/utils/query-state';
  import { todayKey } from '$lib/utils/calendar';
  import TrackList from '$lib/components/TrackList.svelte';
  import CollectionBadge from '$lib/components/CollectionBadge.svelte';
  import { attributionVersion } from '$lib/stores/attribution';
  import TimeRangeSelector from '$lib/components/TimeRangeSelector.svelte';
  import BaseChart from '$lib/components/charts/BaseChart.svelte';
  import { resolveEntityColor, readableTextOn } from '$lib/utils/color';
  import { canvasColors } from '$lib/stores/theme.svelte';
  import { GRID, TOOLTIP_BASE, SPLIT_LINE, AXIS_LINE, AXIS_LABEL, SANS_STACK, zoomX, tooltipPoint, tooltipTuplePoints, measureTextWidth, truncateToWidth, niceAxisMax, MONO_STACK, type TooltipParams, type ChartClickEvent } from '$lib/utils/chart';
  import { nowPlayingStore } from '$lib/stores/now-playing.svelte';
  import { playUpdatesStore, targetIdsFor, type PlayUpdate } from '$lib/stores/play-updates.svelte';
  import { statFlashStore } from '$lib/stores/stat-flash.svelte';
  import { applyPlayToTopRows, rankMoves } from '$lib/utils/optimistic-play';
  import { openEntityContextMenu } from '$lib/utils/entity-context';
  import RankCell from '$lib/components/RankCell.svelte';
  import LiveEq from '$lib/components/LiveEq.svelte';
  import IconPlus from '$lib/icons/IconPlus.svelte';
  import IconCheckSmall from '$lib/icons/IconCheckSmall.svelte';
  import EntityTypePicker, { toPlural, toSingular } from '$lib/components/EntityTypePicker.svelte';
  import { shortcutStore } from '$lib/stores/keyboard-shortcuts.svelte';
  import type { EChartsOption } from 'echarts';

  let activeTab = $state<'tracks' | 'artists' | 'albums'>('tracks');
  let range = $state('month');
  let startDate = $state('');
  let endDate = $state('');
  // día en que acaba el rango con nombre ('' = hoy): el ranking a esa fecha (?asOf=)
  let asOf = $state('');
  let metric = $state<RankingMetric>('time');
  let lookback = $state<RankChangeLookback>('disabled');

  const LOOKBACK_QUALIFYING_RANGES = new Set(['3months', '6months', 'year', 'thisYear', 'all']);
  let showRankChanges = $derived(lookback !== 'disabled' && LOOKBACK_QUALIFYING_RANGES.has(range));

  let topTracks = $state<TopTrackItem[]>([]);
  let topArtists = $state<TopArtistItem[]>([]);
  let topAlbums = $state<TopAlbumItem[]>([]);
  let loading = $state(true);
  let barColors = $state<[number, number, number][]>([]);
  let chartMode = $state<'bar' | 'velocity'>('bar');
  const CHART_COUNT_OPTIONS = [5, 10, 20, 30, 50] as const;
  const DEFAULT_CHART_COUNT = 10;
  const CHART_COUNT_KEY = 'sis:topChartCount';
  let chartCount = $state(DEFAULT_CHART_COUNT);
  const fetchCtrl = createFetchController();

  function loadChartCount(): number {
    if (typeof localStorage === 'undefined') return DEFAULT_CHART_COUNT;
    const v = Number(localStorage.getItem(CHART_COUNT_KEY));
    return (CHART_COUNT_OPTIONS as readonly number[]).includes(v) ? v : DEFAULT_CHART_COUNT;
  }

  function setChartCount(n: number) {
    chartCount = n;
    if (typeof localStorage !== 'undefined') localStorage.setItem(CHART_COUNT_KEY, String(n));
  }

  // --- bar chart ---
  // color de cada fila: para álbumes (y tracks, a través del suyo) el pick manual del
  // álbum manda sobre el extraído de la portada; los artistas solo tienen foto
  async function extractBarColors(tab: string, tracks: TopTrackItem[], artistsList: TopArtistItem[], albumsList: TopAlbumItem[], count: number) {
    if (tab === 'artists') {
      return Promise.all(artistsList.slice(0, count).map(a => resolveEntityColor(null, a.artist?.imageUrl)));
    }
    const albumsOf = tab === 'tracks'
      ? tracks.slice(0, count).map(t => t.track?.album ?? null)
      : albumsList.slice(0, count).map(a => a.album ?? null);
    return Promise.all(albumsOf.map(al => resolveEntityColor(al?.color, al?.imageUrl)));
  }

  function metricValue(item: { playCount: number; totalMs: number }): number {
    return metric === 'plays' ? item.playCount : item.totalMs / 60_000;
  }

  function formatChartValue(ms: number): string {
    if (metric === 'plays') return String(ms);
    const h = Math.floor(ms / 60);
    const m = Math.round(ms % 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  let chartEntityIds = $derived.by(() => {
    if (activeTab === 'tracks') return topTracks.slice(0, chartCount).map(t => t.trackId).reverse();
    if (activeTab === 'artists') return topArtists.slice(0, chartCount).map(a => a.artistId).reverse();
    return topAlbums.slice(0, chartCount).map(a => a.albumId).reverse();
  });

  // filas del bar chart en orden de ranking (posición 0 = nº1). El chart las
  // invierte para pintar de arriba abajo
  interface ChartRow { name: string; value: number; image: string | null }

  let chartRows = $derived.by<ChartRow[]>(() => {
    if (activeTab === 'tracks') {
      return topTracks.slice(0, chartCount).map(t => ({ name: t.track?.name ?? 'Unknown', value: metricValue(t), image: t.track?.album?.imageUrl ?? null }));
    }
    if (activeTab === 'artists') {
      return topArtists.slice(0, chartCount).map(a => ({ name: a.artist?.name ?? 'Unknown', value: metricValue(a), image: a.artist?.imageUrl ?? null }));
    }
    return topAlbums.slice(0, chartCount).map(a => ({ name: a.album?.name ?? 'Unknown', value: metricValue(a), image: a.album?.imageUrl ?? null }));
  });

  // --- geometría de las etiquetas del bar chart ---
  // el nombre va DENTRO de la barra cuando cabe y fuera, delante de su cifra,
  // cuando no. "Caber" es una pregunta en píxeles, así que el eje se fija a un
  // techo propio (niceAxisMax) en vez de dejar que echarts elija el suyo, que no
  // es consultable hasta después de pintar: con el techo fijado, cada barra mide
  // exactamente valor/techo del ancho útil del grid
  const COVER_SIZE = 26;
  const COVER_GAP = 8;
  const GRID_LEFT = COVER_SIZE + COVER_GAP * 2;
  const GRID_RIGHT = 55;
  const BAR_WIDTH = 28;
  const NAME_FONT_SIZE = 12;
  // aire entre el borde de la barra y el texto, dentro y fuera
  const LABEL_DISTANCE = 6;
  // aire que debe sobrar dentro de la barra detrás del nombre para que se
  // considere que cabe: pegado al borde derecho se lee como desbordado
  const NAME_TAIL = 6;
  // separación entre el nombre que ha salido fuera y la cifra que lo sigue
  const NAME_STAT_GAP = 8;
  const STAT_FONT_SIZE = 11;
  // el nombre que sale fuera puede pintarse sobre el margen que el grid reserva
  // a la derecha: su límite real es el borde del canvas, no el del grid
  const CANVAS_RIGHT_MARGIN = 4;
  // extremos de opacidad del degradado de cada barra, de su izquierda a su derecha
  const FILL_HEAD_ALPHA = 0.9;
  const FILL_TAIL_ALPHA = 0.3;
  const DEFAULT_RGB: [number, number, number] = [29, 185, 84];

  let chartHostWidth = $state(0);

  let barAxisMax = $derived(niceAxisMax(Math.max(0, ...chartRows.map(r => r.value))));

  // filas tal y como se pintan: invertidas (echarts numera las categorías de
  // abajo arriba) y con la decisión de colocación ya tomada, que el nombre y el
  // desplazamiento de la cifra tienen que compartir para no pisarse
  let barRows = $derived.by(() => {
    const plotWidth = Math.max(0, chartHostWidth - GRID_LEFT - GRID_RIGHT);
    const nameFont = `${NAME_FONT_SIZE}px ${SANS_STACK}`;
    const statFont = `${STAT_FONT_SIZE}px ${MONO_STACK}`;
    const rightLimit = chartHostWidth - CANVAS_RIGHT_MARGIN;

    return chartRows.map((row, i) => {
      const barWidth = (row.value / barAxisMax) * plotWidth;
      const statWidth = measureTextWidth(formatChartValue(row.value), statFont);
      const fullWidth = measureTextWidth(row.name, nameFont);

      // hueco a cada lado: dentro es lo que queda de barra descontando el aire de
      // sus dos bordes; fuera, lo que va del final de la barra hasta su cifra
      const insideRoom = barWidth - LABEL_DISTANCE - NAME_TAIL;
      const outsideRoom = rightLimit - (GRID_LEFT + barWidth + LABEL_DISTANCE) - NAME_STAT_GAP - statWidth;

      // dentro si cabe entero; si no, fuera si cabe entero ahí. Recortar es el
      // último recurso y se hace contra el mayor de los dos huecos, no contra un
      // tope de caracteres: un nombre que cabe no debe perder ni un carácter
      const inside = fullWidth <= insideRoom || (fullWidth > outsideRoom && insideRoom >= outsideRoom);
      const room = inside ? insideRoom : outsideRoom;
      const name = fullWidth <= room ? row.name : truncateToWidth(row.name, nameFont, room);
      const nameWidth = measureTextWidth(name, nameFont);
      const rgb = barColors[i] ?? DEFAULT_RGB;

      // el degradado se apaga hacia la derecha, así que un nombre que ocupa casi
      // toda una barra corta se lee sobre un relleno mucho más flojo que el de
      // una larga: el contraste se decide en el punto medio del propio texto
      const midpoint = barWidth > 0 ? Math.min(1, (LABEL_DISTANCE + nameWidth / 2) / barWidth) : 0;
      const alpha = FILL_HEAD_ALPHA + (FILL_TAIL_ALPHA - FILL_HEAD_ALPHA) * midpoint;

      return {
        ...row,
        name,
        fullName: row.name,
        nameWidth,
        inside,
        rgb,
        nameColor: inside ? readableTextOn(rgb, alpha) : canvasColors().text,
      };
    }).reverse();
  });

  let barChartOption = $derived.by<EChartsOption>(() => {
    const rich: Record<string, any> = {};
    barRows.forEach((row, i) => {
      rich[`img${i}`] = {
        backgroundColor: row.image ? { image: row.image } : canvasColors().placeholder,
        width: COVER_SIZE,
        height: COVER_SIZE,
        borderRadius: activeTab === 'artists' ? COVER_SIZE / 2 : 2,
        align: 'left',
      };
    });

    return {
      grid: { top: 10, bottom: 5, right: GRID_RIGHT, containLabel: false, left: GRID_LEFT },
      tooltip: {
        ...TOOLTIP_BASE,
        axisPointer: { type: 'shadow' },
        formatter: (params: TooltipParams) => {
          const p = tooltipPoint(params);
          // el nombre en sans (es texto, no cifra); el valor se queda en el mono del
          // tooltip. Se enseña entero aunque su etiqueta haya tenido que recortarse
          const name = barRows[p.dataIndex]?.fullName ?? p.name;
          return `<span style="font-family: var(--font-sans)">${name}</span><br/>${metric === 'plays' ? `${p.value} plays` : formatChartValue(p.value)}`;
        },
      },
      xAxis: {
        type: 'value',
        min: 0,
        max: barAxisMax,
        splitLine: { ...SPLIT_LINE },
        axisLabel: { ...AXIS_LABEL, formatter: (v: number) => metric === 'plays' ? String(v) : formatChartValue(v) },
      },
      yAxis: {
        type: 'category',
        data: barRows.map(r => r.name),
        axisLine: { ...AXIS_LINE },
        axisTick: { show: false },
        // el eje ya solo lleva la portada: el nombre vive ahora sobre la barra
        axisLabel: {
          rich,
          align: 'left',
          margin: COVER_SIZE + COVER_GAP,
          formatter: (_name: string, index: number) => `{img${index}|}`,
        },
        triggerEvent: true,
      },
      series: [{
        type: 'bar',
        barWidth: BAR_WIDTH,
        data: barRows.map((row) => {
          const [r, g, b] = row.rgb;
          return {
            value: row.value,
            itemStyle: {
              color: {
                type: 'linear' as const,
                x: 0, y: 0, x2: 1, y2: 0,
                colorStops: [
                  { offset: 0, color: `rgba(${r},${g},${b},${FILL_HEAD_ALPHA})` },
                  { offset: 1, color: `rgba(${r},${g},${b},${FILL_TAIL_ALPHA})` },
                ],
              },
              borderRadius: [0, 2, 2, 0],
            },
            // cuando el nombre no cabe dentro sale delante de la cifra, así que la
            // cifra se aparta justo lo que ocupa. El offset se escribe SIEMPRE: al
            // remerger la opción, una clave ausente no borra la del render anterior
            label: { offset: row.inside ? [0, 0] : [row.nameWidth + NAME_STAT_GAP, 0] },
          };
        }),
        cursor: 'pointer',
        label: {
          show: true,
          position: 'right',
          distance: LABEL_DISTANCE,
          color: canvasColors().muted,
          fontSize: STAT_FONT_SIZE,
          formatter: (params: TooltipParams) => { const p = tooltipPoint(params); return formatChartValue(p.value); },
        },
      }, {
        // una serie de barras solo admite UNA etiqueta por dato, y aquí hacen falta
        // dos anclajes distintos (nombre y cifra): esta serie calca la geometría de
        // la anterior (barGap -100% la superpone), no pinta nada y solo existe para
        // colgar de ella la etiqueta del nombre, que al dibujarse después queda
        // por encima de las barras
        type: 'bar',
        barWidth: BAR_WIDTH,
        barGap: '-100%',
        silent: true,
        tooltip: { show: false },
        itemStyle: { color: 'transparent' },
        emphasis: { disabled: true },
        data: barRows.map(row => ({
          value: row.value,
          label: { position: row.inside ? 'insideLeft' : 'right', color: row.nameColor },
        })),
        label: {
          show: true,
          distance: LABEL_DISTANCE,
          fontSize: NAME_FONT_SIZE,
          fontFamily: SANS_STACK,
          formatter: '{b}',
        },
      }],
    };
  });

  function handleBarChartClick(params: ChartClickEvent) {
    let dataIdx: number;
    if (params.componentType === 'yAxis') {
      // el eje se construye siempre como uno solo (categoryAxis), pero el tipo de
      // EChartsOption['yAxis'] es "uno o varios" y `data` sólo existe en la rama de
      // categorías: se estrecha a la forma que de verdad se lee
      const yAxis = barChartOption.yAxis;
      const axis = (Array.isArray(yAxis) ? yAxis[0] : yAxis) as { data?: string[] } | undefined;
      const names = axis?.data;
      dataIdx = names ? names.indexOf(String(params.value)) : -1;
    } else {
      dataIdx = params.dataIndex;
    }
    if (dataIdx == null || dataIdx < 0 || dataIdx >= chartEntityIds.length) return;
    const id = chartEntityIds[dataIdx];
    const prefix = activeTab === 'tracks' ? 'track' : activeTab === 'artists' ? 'artist' : 'album';
    goto(`/${prefix}/${id}`);
  }

  // --- velocity chart (auto top 10) ---
  // fallback cuando aún no hay color extraído de la portada
  const DEFAULT_VEL_RGB: [number, number, number] = [29, 185, 84];
  type VelEntry = { id: string; name: string; points: [string, number][] };
  let velSeries = $state<VelEntry[]>([]);
  let velLoading = $state(false);
  let velHiddenIds = $state<Set<string>>(new Set());

  // mapa id -> { imageUrl, color } reusando los colores extraídos del bar chart.
  // barColors está indexado por posición en topX.slice(0, chartCount), igual que las portadas.
  let velMeta = $derived.by(() => {
    type Meta = { imageUrl: string | null; rgb: [number, number, number] };
    const meta = new Map<string, Meta>();
    if (activeTab === 'tracks') {
      topTracks.slice(0, chartCount).forEach((t, i) => {
        meta.set(t.trackId, {
          imageUrl: t.track?.album?.imageUrl ?? null,
          rgb: barColors[i] ?? DEFAULT_VEL_RGB,
        });
      });
    } else if (activeTab === 'artists') {
      topArtists.slice(0, chartCount).forEach((a, i) => {
        meta.set(a.artistId, {
          imageUrl: a.artist?.imageUrl ?? null,
          rgb: barColors[i] ?? DEFAULT_VEL_RGB,
        });
      });
    } else {
      topAlbums.slice(0, chartCount).forEach((a, i) => {
        meta.set(a.albumId, {
          imageUrl: a.album?.imageUrl ?? null,
          rgb: barColors[i] ?? DEFAULT_VEL_RGB,
        });
      });
    }
    return meta;
  });

  function rgbToCss([r, g, b]: [number, number, number]): string {
    return `rgb(${r},${g},${b})`;
  }

  function velMetricValue(s: { play_count: number; total_ms: number }): number {
    return metric === 'plays' ? s.play_count : s.total_ms / 60_000;
  }

  function velFormatValue(v: number): string {
    if (metric === 'plays') return formatNumber(Math.round(v));
    const h = Math.floor(v / 60);
    const m = Math.round(v % 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function velFormatMetric(v: number): string {
    return metric === 'plays' ? `${formatNumber(Math.round(v))} plays` : velFormatValue(v);
  }

  function seriesToCumulative(raw: { period: string; play_count: number; total_ms: number }[], id: string, name: string): VelEntry | null {
    const sorted = [...raw].sort((a, b) => a.period.localeCompare(b.period));
    let acc = 0;
    const points: [string, number][] = sorted.map((s) => {
      acc += velMetricValue(s);
      return [s.period, acc];
    });
    return points.length > 0 ? { id, name, points } : null;
  }

  async function loadVelocity(tab: typeof activeTab, entries: { id: string; name: string }[], r: string) {
    if (entries.length === 0) { velSeries = []; return; }
    velLoading = true;
    // con rango personalizado o anclado la ventana va en las fechas, no sólo en el nombre
    const dates = rangeWindow();
    try {
      const results = await Promise.all(entries.map(async ({ id, name }) => {
        try {
          let series: { period: string; play_count: number; total_ms: number }[];
          if (tab === 'tracks') {
            series = (await api.trackDetail(id, r, undefined, dates)).series;
          } else if (tab === 'artists') {
            series = (await api.artistDetail(id, r, { dates })).series;
          } else {
            series = (await api.albumDetail(id, r, undefined, undefined, dates)).series;
          }
          return seriesToCumulative(series, id, name);
        } catch { return null; }
      }));
      velSeries = results.filter((s): s is VelEntry => s !== null);
    } finally {
      velLoading = false;
    }
  }

  let velTopEntries = $derived.by(() => {
    if (activeTab === 'tracks') return topTracks.slice(0, chartCount).filter(t => t.track).map(t => ({ id: t.trackId, name: t.track!.name }));
    if (activeTab === 'artists') return topArtists.slice(0, chartCount).filter(a => a.artist).map(a => ({ id: a.artistId, name: a.artist!.name }));
    return topAlbums.slice(0, chartCount).filter(a => a.album).map(a => ({ id: a.albumId, name: a.album!.name }));
  });

  // sólo con la vista velocity delante: cada carga son N detalles completos, y cargarla
  // con la gráfica en barras era el 74% de todas las peticiones de detalle en prod. la
  // clave es lo que cambia la serie (ids, rango, fechas, métrica) y no el array: un play
  // optimista recrea las listas con los mismos ids y no debe recargar nada
  let velKey = $derived(
    chartMode === 'velocity' && !loading && velTopEntries.length > 0
      ? [activeTab, range, startDate, endDate, asOf, metric, velTopEntries.map(e => e.id).join(',')].join('|')
      : '',
  );
  let velLoadedKey = '';
  $effect(() => {
    const key = velKey;
    if (!key || key === velLoadedKey) return;
    velLoadedKey = key;
    untrack(() => loadVelocity(activeTab, velTopEntries, range));
  });

  let velChartOption = $derived.by<EChartsOption>(() => {
    if (velSeries.length === 0) return {} as EChartsOption;

    const isArtists = activeTab === 'artists';
    const COVER = 18;

    const series = velSeries
      .filter((s) => !velHiddenIds.has(s.id))
      .map((s) => {
        const meta = velMeta.get(s.id);
        const color = rgbToCss(meta?.rgb ?? DEFAULT_VEL_RGB);
        const imageUrl = meta?.imageUrl ?? null;
        const richKey = `img_${s.id.replace(/[^a-zA-Z0-9]/g, '')}`;
        const MAX_NAME = 16;
        const displayName = s.name.length > MAX_NAME ? s.name.slice(0, MAX_NAME - 1) + '…' : s.name;
        const rich: Record<string, any> = {
          name: { color, fontWeight: 700, fontSize: 11, padding: [0, 0, 0, 6], verticalAlign: 'middle' },
        };
        if (imageUrl) {
          rich[richKey] = {
            backgroundColor: { image: imageUrl },
            width: COVER,
            height: COVER,
            borderRadius: isArtists ? COVER / 2 : 2,
          };
        } else {
          rich[richKey] = {
            backgroundColor: canvasColors().placeholder,
            width: COVER,
            height: COVER,
            borderRadius: isArtists ? COVER / 2 : 2,
          };
        }
        return {
          id: s.id,
          name: s.name,
          type: 'line' as const,
          showSymbol: false,
          smooth: false,
          cursor: 'pointer',
          data: s.points,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          emphasis: { lineStyle: { width: 3 } },
          labelLayout: { moveOverlap: 'shiftY' as const },
          endLabel: {
            show: true,
            formatter: `{${richKey}|} {name|${displayName}}`,
            rich,
            padding: [2, 0, 0, 0],
          },
        };
      });

    return {
      grid: { ...GRID, right: 150, bottom: 52 },
      dataZoom: zoomX(),
      tooltip: {
        ...TOOLTIP_BASE,
        formatter: (params: TooltipParams) => {
          const list = tooltipTuplePoints(params);
          if (list.length === 0) return '';
          const header = formatShortDate(String(list[0].value[0]));
          const rows = list
            .sort((a, b) => b.value[1] - a.value[1])
            .map(p => `<span style="color:${p.color}">●</span> ${p.seriesName}: <b>${velFormatMetric(p.value[1])}</b>`)
            .join('<br/>');
          return `<b>${header}</b><br/>${rows}`;
        },
      },
      xAxis: {
        type: 'time',
        axisLine: { ...AXIS_LINE },
        axisLabel: { ...AXIS_LABEL },
        splitLine: { show: false },
      },
      yAxis: {
        type: 'value',
        axisLine: { ...AXIS_LINE },
        axisLabel: { ...AXIS_LABEL, formatter: (v: number) => velFormatValue(v) },
        splitLine: { ...SPLIT_LINE },
      },
      series,
    };
  });

  function handleVelocityClick(params: ChartClickEvent) {
    const id = params?.seriesId as string | undefined;
    if (!id) return;
    const next = new Set(velHiddenIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    velHiddenIds = next;
  }

  function showVelocityEntity(id: string) {
    if (!velHiddenIds.has(id)) return;
    const next = new Set(velHiddenIds);
    next.delete(id);
    velHiddenIds = next;
  }

  // limpiar items ocultos cuando cambia el dataset mostrado
  $effect(() => {
    void activeTab;
    void range;
    void metric;
    void startDate;
    void endDate;
    void asOf;
    void chartCount;
    velHiddenIds = new Set();
  });

  // re-extraer colores cuando cambia chartCount (sin recargar datos). sólo depende de
  // chartCount: el resto va en untrack porque leía barColors y lo escribía, y con menos
  // filas que el top N (`barColors.length` nunca llega a `count`) se reejecutaba sin fin
  // — pestaña congelada con 0 filas, ~70% de CPU con pocas. la carga y el play optimista
  // ya extraen los colores ellos mismos
  $effect(() => {
    const count = chartCount;
    untrack(() => {
      if (loading) return;
      const available = activeTab === 'tracks' ? topTracks.length : activeTab === 'artists' ? topArtists.length : topAlbums.length;
      if (barColors.length === Math.min(count, available)) return;
      const signal = fetchCtrl.signal;
      (async () => {
        const colors = await extractBarColors(activeTab, topTracks, topArtists, topAlbums, count);
        if (!signal?.aborted) barColors = colors;
      })();
    });
  });

  // ventana explícita: las fechas de custom o, en un rango con nombre, el día en que acaba
  function rangeWindow(): DateRangeParams | AsOfParams | undefined {
    if (range === 'custom') return startDate && endDate ? { startDate, endDate } : undefined;
    return asOf ? { asOf } : undefined;
  }

  const PAGE_SIZE = 50;
  let visibleCount = $state(PAGE_SIZE);
  let sentinel = $state<HTMLElement | null>(null);
  let observer: IntersectionObserver | null = null;

  // ID que llega vía ?focus=... para hacer scroll al item al cargar la página
  let pendingFocusId = $state<string | null>(null);
  let focusedId = $state<string | null>(null);

  // silent: relectura de reconciliación tras un play ya volcado. Sin spinner y
  // sin rebobinar el scroll infinito, porque la lista ya está en pantalla y sólo
  // se está sustituyendo por la versión del servidor
  async function loadData(silent = false) {
    const signal = fetchCtrl.reset();
    if (!silent) {
      loading = true;
      visibleCount = PAGE_SIZE;
    }
    try {
      const dates = rangeWindow();
      const lb = lookback !== 'disabled' && LOOKBACK_QUALIFYING_RANGES.has(range) ? lookback : undefined;
      // un play confirmado desde la última purga deja viejas todas las listas
      // cacheadas, de cualquier rango que llegue hasta hoy: se purgan antes de leer.
      // untrack: loadData corre dentro del efecto de carga y, sin él, cada play
      // confirmado relanzaría la carga con spinner
      const confirmedSeq = untrack(() => playUpdatesStore.confirmed?.seq ?? 0);
      if (confirmedSeq > topSyncedSeq) {
        topSyncedSeq = confirmedSeq;
        topPurge = invalidateCache('/stats/top-');
      }
      await topPurge;
      // otra carga la ha relevado durante la purga: ya pide ella, con sus parámetros
      if (signal.aborted) return;
      if (activeTab === 'tracks') {
        topTracks = await api.topTracks(range, TOP_PAGE_LIMIT, metric, dates, lb, signal);
      } else if (activeTab === 'artists') {
        topArtists = await api.topArtists(range, TOP_PAGE_LIMIT, metric, dates, lb, signal);
      } else {
        topAlbums = await api.topAlbums(range, TOP_PAGE_LIMIT, metric, dates, lb, signal);
      }
      if (!signal.aborted) {
        barColors = await extractBarColors(activeTab, topTracks, topArtists, topAlbums, chartCount);
      }
    } catch (e) {
      if (isAbortError(e)) return;
      throw e;
    } finally {
      if (!signal.aborted && !silent) loading = false;
      if (!signal.aborted && pendingFocusId) {
        const id = pendingFocusId;
        pendingFocusId = null;
        void focusEntity(id);
      }
    }
  }

  function findIndex(id: string): number {
    if (activeTab === 'tracks') return topTracks.findIndex(t => t.trackId === id);
    if (activeTab === 'artists') return topArtists.findIndex(a => a.artistId === id);
    return topAlbums.findIndex(a => a.albumId === id);
  }

  async function focusEntity(id: string) {
    const idx = findIndex(id);
    if (idx < 0) return;
    if (idx >= visibleCount) visibleCount = Math.min(idx + 1, totalItems());
    focusedId = id;
    await tick();
    const el = await waitForElement(`[data-focus-id="${CSS.escape(id)}"]`);
    if (!el) return;
    // dejar que el navegador termine cualquier scroll pendiente (p.ej. el reset
    // de SvelteKit tras la navegación) antes de posicionar el item
    await nextFrame();
    await nextFrame();
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // limpiar el parámetro de URL después de que el scroll haya tenido tiempo de ejecutarse
    setTimeout(() => setQueryParams({ focus: null }), 1000);
    setTimeout(() => { if (focusedId === id) focusedId = null; }, 2000);
  }

  function totalItems(): number {
    if (activeTab === 'tracks') return topTracks.length;
    if (activeTab === 'artists') return topArtists.length;
    return topAlbums.length;
  }

  function setRange(r: string) {
    range = r;
    if (r !== 'custom') {
      startDate = '';
      endDate = '';
      setQueryParams({ range: r, tab: activeTab, startDate: null, endDate: null });
    } else {
      // default a últimos 30 días si no hay fechas, o a los 30 que acaban en el día
      // anclado: custom ya trae su propio fin, así que el ancla se disuelve en él
      if (!startDate || !endDate) {
        const now = asOf ? new Date(asOf) : new Date();
        endDate = now.toISOString().split('T')[0];
        const start = new Date(now);
        start.setDate(start.getDate() - 30);
        startDate = start.toISOString().split('T')[0];
      }
      asOf = '';
      setQueryParams({ range: r, tab: activeTab, startDate, endDate, asOf: null });
    }
  }

  function setAsOf(day: string) {
    // hoy (o después) es "ahora": sin ancla, la ventana vuelve a llegar al último play
    asOf = day && day < todayKey() ? day : '';
    setQueryParams({ asOf: asOf || null });
  }

  function setCustomDates(s: string, e: string) {
    startDate = s;
    endDate = e;
    setQueryParams({ startDate: s, endDate: e });
  }

  function setTab(t: 'tracks' | 'artists' | 'albums') {
    activeTab = t;
    setQueryParams({ tab: t, range });
  }

  let initialized = false;

  // sincroniza el estado local con los query params; se llama al montar y en cada
  // navegación posterior (los links a /top?focus=... no remontan el componente)
  function syncFromUrl() {
    const newRange = getQueryParam('range', 'month');
    const newStartDate = getQueryParam('startDate', '');
    const newEndDate = getQueryParam('endDate', '');
    const newAsOf = getQueryParam('asOf', '');
    const newTab = getQueryParam('tab', 'tracks') as 'tracks' | 'artists' | 'albums';
    const changed = newRange !== range || newStartDate !== startDate
      || newEndDate !== endDate || newAsOf !== asOf || newTab !== activeTab;
    range = newRange;
    startDate = newStartDate;
    endDate = newEndDate;
    asOf = newAsOf;
    activeTab = newTab;
    const focus = getQueryParam('focus', '') || null;
    if (!focus) return;
    // si va a haber recarga de datos (o ya hay una en curso), loadData consume
    // el focus al terminar; si no, los datos ya están y se puede enfocar directo
    if (changed || loading) pendingFocusId = focus;
    else void focusEntity(focus);
  }

  afterNavigate(() => {
    if (initialized) syncFromUrl();
  });

  onMount(() => {
    metric = getRankingMetric();
    lookback = getRankChangeLookback();
    chartCount = loadChartCount();
    syncFromUrl();
    initialized = true;

    observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && visibleCount < totalItems()) {
          visibleCount = Math.min(visibleCount + PAGE_SIZE, totalItems());
        }
      },
      { threshold: 0.1 },
    );

    return () => observer?.disconnect();
  });

  const RANGES = ['week', 'month', '3months', '6months', 'year', 'thisYear', 'all'];
  const TABS: ('tracks' | 'artists' | 'albums')[] = ['tracks', 'albums', 'artists'];

  shortcutStore.registerPageShortcuts(
    [
      { key: '1', description: 'Tracks', category: 'page' },
      { key: '2', description: 'Albums', category: 'page' },
      { key: '3', description: 'Artists', category: 'page' },
      { key: '[', description: 'Previous range', category: 'page' },
      { key: ']', description: 'Next range', category: 'page' },
    ],
    (e) => {
      if (e.key === '1' || e.key === '2' || e.key === '3') {
        e.preventDefault();
        setTab(TABS[+e.key - 1]);
        return true;
      }
      if (e.key === '[' || e.key === ']') {
        const idx = RANGES.indexOf(range);
        if (idx < 0) return false;
        const next = e.key === '[' ? idx - 1 : idx + 1;
        if (next >= 0 && next < RANGES.length) { e.preventDefault(); setRange(RANGES[next]); }
        return true;
      }
      return false;
    },
  );
  onDestroy(() => shortcutStore.unregisterPageShortcuts());

  $effect(() => {
    if (sentinel && observer) observer.observe(sentinel);
  });

  // --- play recién terminado: parche optimista ---
  //
  // Se queda en local a propósito. Releer sería purgar '/stats/top-' entero
  // (todas las variantes de rango cacheadas) una vez por track para ganar una
  // fila; el TTL normal de 10 min ya reconcilia. Ver optimistic-play.ts.
  let lastOptimisticSeq = 0;

  // el parche sólo vale si la ventana visible llega hasta ahora: un rango
  // custom que termina en el pasado, o uno anclado, no puede recibir el play de hoy
  function rangeIncludesNow(): boolean {
    if (range !== 'custom') return !asOf;
    return !!endDate && endDate >= new Date().toISOString().slice(0, 10);
  }

  function headIds(): string {
    if (activeTab === 'tracks') return topTracks.slice(0, chartCount).map(t => t.trackId).join(',');
    if (activeTab === 'artists') return topArtists.slice(0, chartCount).map(a => a.artistId).join(',');
    return topAlbums.slice(0, chartCount).map(a => a.albumId).join(',');
  }

  // ids de la pestaña activa en su orden actual, para diffear el reordenamiento
  function orderedIds(): string[] {
    if (activeTab === 'tracks') return topTracks.map(t => t.trackId);
    if (activeTab === 'artists') return topArtists.map(a => a.artistId);
    return topAlbums.map(a => a.albumId);
  }

  function applyOptimisticPlay(update: PlayUpdate) {
    // una carga en vuelo va a sustituir las filas con la verdad del servidor:
    // parchear ahora sería trabajo tirado (o un doble conteo si la respuesta ya
    // trae el play)
    if (loading || !rangeIncludesNow()) return;

    const ids = targetIdsFor(update, activeTab);
    const before = headIds();
    const orderBefore = orderedIds();
    if (activeTab === 'tracks') {
      topTracks = applyPlayToTopRows(topTracks, t => t.trackId, ids, update.playedMs, metric);
    } else if (activeTab === 'artists') {
      topArtists = applyPlayToTopRows(topArtists, a => a.artistId, ids, update.playedMs, metric);
    } else {
      topAlbums = applyPlayToTopRows(topAlbums, a => a.albumId, ids, update.playedMs, metric);
    }
    // flecha en cada fila que ha cambiado de puesto, no sólo en la que sumó
    statFlashStore.move(rankMoves(orderBefore, orderedIds()));

    // los colores de las barras van por posición, así que si el reordenamiento
    // toca la cabeza hay que reextraerlos o la barra i se quedaría con el color
    // de quien ocupaba antes ese puesto (las imágenes ya están en la cache del
    // navegador: no hay descarga nueva)
    if (headIds() !== before) {
      extractBarColors(activeTab, topTracks, topArtists, topAlbums, chartCount)
        .then(colors => { barColors = colors; })
        .catch(() => {});
    }
  }

  $effect(() => {
    const update = playUpdatesStore.optimistic;
    if (!update || update.seq <= lastOptimisticSeq) return;
    lastOptimisticSeq = update.seq;
    // untrack: applyOptimisticPlay lee y escribe las mismas listas, y sin esto
    // el efecto se reengancharía a su propia escritura
    untrack(() => applyOptimisticPlay(update));
  });

  // Cuando el play ya está en el historial se relee de verdad, en silencio. No
  // es por las cifras (el parche optimista suma exactamente lo mismo que el
  // servidor), sino por la cache: la entrada SWR sigue teniendo la lista de
  // antes del play, así que sin esto salir de la página y volver dentro del TTL
  // haría RETROCEDER lo que se acaba de ver moverse.
  //
  // El purgado de '/stats/top-' es ancho, así que lo paga esta página y no el
  // layout: un purgado global por cada track dejaría sin cache al dashboard, que
  // lee los mismos tops. Lo hace loadData (ver topSyncedSeq): aquí, con la página
  // montada, y si no la primera lectura al volver a ella, que es lo que hace que
  // el enlace de un cambio de puesto llegue con el puesto bueno.
  let lastConfirmedSeq = 0;

  $effect(() => {
    const batch = playUpdatesStore.confirmed;
    if (!batch || batch.seq <= lastConfirmedSeq) return;
    lastConfirmedSeq = batch.seq;
    untrack(() => {
      if (loading || !rangeIncludesNow()) return;
      if (!batch.updates.some(u => targetIdsFor(u, activeTab).length > 0)) return;
      loadData(true).catch(() => {});
    });
  });

  $effect(() => {
    void activeTab;
    void range;
    void metric;
    void startDate;
    void endDate;
    void asOf;
    // un merge, una colección o unos créditos corregidos cambian a qué entidad cuenta
    // cada play (ver attributionVersion): hay que releer cuando alguien toca uno
    void attributionVersion();
    if (initialized) loadData();
  });

  // --- playlist creation ---
  let creatingPlaylist = $state(false);
  let createdPlaylistId = $state<number | null>(null);

  // reset cuando cambia tab/range
  $effect(() => {
    void activeTab;
    void range;
    void startDate;
    void endDate;
    void asOf;
    createdPlaylistId = null;
  });

  function singularTab(t: 'tracks' | 'artists' | 'albums'): 'track' | 'album' | 'artist' {
    if (t === 'tracks') return 'track';
    if (t === 'albums') return 'album';
    return 'artist';
  }

  async function createTopPlaylist() {
    if (creatingPlaylist) return;
    creatingPlaylist = true;
    try {
      const params: Record<string, unknown> = {
        entityType: singularTab(activeTab),
        range,
        sort: metric,
        limit: 50,
      };
      if (range === 'custom' && startDate && endDate) {
        params.startDate = startDate;
        params.endDate = endDate;
      } else if (asOf) {
        params.asOf = asOf;
      }
      const result = await api.generatePlaylist({ strategy: 'top', params });
      if ('id' in result) createdPlaylistId = result.libraryPlaylistId ?? result.id;
    } catch { /* silently fail */ }
    finally { creatingPlaylist = false; }
  }
</script>

<EntityTypePicker value={toSingular(activeTab)} onchange={(t) => setTab(toPlural(t))} />

<div class="range-row">
  <TimeRangeSelector value={range} onchange={setRange} {startDate} {endDate} ondatechange={setCustomDates} {asOf} onasofchange={setAsOf} />
  {#if !loading}
    {#if createdPlaylistId}
      <a href="/playlists/{createdPlaylistId}" class="range-btn range-btn--playlist range-btn--ok">
        <IconCheckSmall />
        Created
      </a>
    {:else}
      <button
        class="range-btn range-btn--playlist"
        class:range-btn--busy={creatingPlaylist}
        onclick={createTopPlaylist}
        disabled={creatingPlaylist}
        title="Create Spotify playlist from current top"
      >
        {#if creatingPlaylist}
          <span class="btn-spinner"></span>
          Creating…
        {:else}
          <IconPlus />
          Playlist
        {/if}
      </button>
    {/if}
  {/if}
</div>

{#if loading}
  <div class="loading">
    <div class="spinner"></div>
  </div>
{:else}
  <div class="card chart-card">
    <div class="chart-controls">
      <select
        class="chart-count-select"
        value={chartCount}
        onchange={(e) => setChartCount(+(e.currentTarget as HTMLSelectElement).value)}
        title="Number of entities shown"
      >
        {#each CHART_COUNT_OPTIONS as n}
          <option value={n}>Top {n}</option>
        {/each}
      </select>
      <div class="chart-mode-toggle">
        <button class:active={chartMode === 'bar'} onclick={() => chartMode = 'bar'}>Bar</button>
        <button class:active={chartMode === 'velocity'} onclick={() => chartMode = 'velocity'}>Velocity</button>
      </div>
    </div>
    {#if chartMode === 'bar'}
      <!-- el ancho del host es lo que decide si cada nombre cabe dentro de su barra:
           hasta medirlo no se monta el chart, para no pintar un primer frame con
           todos los nombres fuera y corregirlo después -->
      <div bind:clientWidth={chartHostWidth}>
        {#if chartHostWidth > 0}
          <BaseChart option={barChartOption} height="{Math.max(chartCount * 44 + 30, 360)}px" onclick={handleBarChartClick} />
        {/if}
      </div>
    {:else if velLoading}
      <div class="vel-loading" style:height="{Math.max(chartCount * 22 + 180, 380)}px"><div class="spinner"></div></div>
    {:else if velSeries.length > 0}
      <BaseChart option={velChartOption} height="{Math.max(chartCount * 22 + 180, 380)}px" replaceMerge={['series']} onclick={handleVelocityClick} />
      {#if velHiddenIds.size > 0}
        <div class="vel-hidden-row">
          <span class="vel-hidden-label">Hidden:</span>
          {#each velSeries as s (s.id)}
            {#if velHiddenIds.has(s.id)}
              {@const meta = velMeta.get(s.id)}
              <button
                class="vel-hidden-chip"
                onclick={() => showVelocityEntity(s.id)}
                title="Show {s.name}"
                style:border-left-color={meta ? rgbToCss(meta.rgb) : undefined}
              >
                {#if meta?.imageUrl}
                  <img
                    class="vel-hidden-cover"
                    class:vel-hidden-cover--round={activeTab === 'artists'}
                    src={meta.imageUrl}
                    alt=""
                  />
                {:else}
                  <span
                    class="vel-hidden-cover vel-hidden-cover--placeholder"
                    class:vel-hidden-cover--round={activeTab === 'artists'}
                  ></span>
                {/if}
                {s.name}
              </button>
            {/if}
          {/each}
        </div>
      {/if}
    {/if}
  </div>

  {#if activeTab === 'tracks'}
    <TrackList items={topTracks.slice(0, visibleCount)} showRank {showRankChanges} {metric} focusId={focusedId} />
  {:else if activeTab === 'artists'}
    <div class="track-list">
      {#each topArtists.slice(0, visibleCount) as item, i}
        {#if item.artist}
          {@const live = nowPlayingStore.isLive('artist', item.artistId)}
          <a
            href="/artist/{item.artistId}"
            class="track-item"
            class:track-item--live={live}
            class:track-item--focused={focusedId === item.artistId}
            data-focus-id={item.artistId}
            oncontextmenu={openEntityContextMenu({ type: 'artist', id: item.artistId, name: item.artist.name, imageUrl: item.artist.imageUrl })}
          >
            <RankCell
              rank={i + 1}
              id={item.artistId}
              rankChange={showRankChanges ? item.rankChange : undefined}
              isNew={showRankChanges && item.isNew}
            />
            {#if item.artist.imageUrl}
              <span class="track-art-link">
                <img class="track-art" src={item.artist.imageUrl} alt={item.artist.name} style="border-radius: 50%;" />
                {#if live}<LiveEq round />{/if}
              </span>
            {:else}
              <div class="track-art" style="border-radius: 50%;"></div>
            {/if}
            <div class="track-info">
              <div class="track-name">{item.artist.name}</div>
            </div>
            <div class="track-meta">
              <div class="track-plays" class:stat-flash={statFlashStore.isFlashing(item.artistId)}>{metric === 'plays' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
              <div class="track-time" class:stat-flash={statFlashStore.isFlashing(item.artistId)}>{metric === 'time' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
            </div>
          </a>
        {/if}
      {/each}
    </div>
  {:else}
    <div class="track-list">
      {#each topAlbums.slice(0, visibleCount) as item, i}
        {#if item.album}
          {@const live = nowPlayingStore.isLive('album', item.albumId)}
          <a
            href="/album/{item.albumId}"
            class="track-item"
            class:track-item--live={live}
            class:track-item--focused={focusedId === item.albumId}
            data-focus-id={item.albumId}
            oncontextmenu={openEntityContextMenu({ type: 'album', id: item.albumId, name: item.album.name, imageUrl: item.album.imageUrl, parentArtistId: item.artists?.[0]?.id })}
          >
            <RankCell
              rank={i + 1}
              id={item.albumId}
              rankChange={showRankChanges ? item.rankChange : undefined}
              isNew={showRankChanges && item.isNew}
            />
            {#if item.album.imageUrl}
              <span class="track-art-link">
                <img class="track-art" src={item.album.imageUrl} alt={item.album.name} />
                {#if live}<LiveEq />{/if}
              </span>
            {:else}
              <div class="track-art"></div>
            {/if}
            <div class="track-info">
              <div class="track-name">{item.album.name}<CollectionBadge id={item.albumId} /></div>
              <div class="track-artist">{item.album.releaseDate ?? ''}</div>
            </div>
            <div class="track-meta">
              <div class="track-plays" class:stat-flash={statFlashStore.isFlashing(item.albumId)}>{metric === 'plays' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
              <div class="track-time" class:stat-flash={statFlashStore.isFlashing(item.albumId)}>{metric === 'time' ? `${item.playCount} plays` : formatDuration(item.totalMs)}</div>
            </div>
          </a>
        {/if}
      {/each}
    </div>
  {/if}

  {#if visibleCount < totalItems()}
    <div class="scroll-sentinel" bind:this={sentinel}>
      <div class="spinner"></div>
    </div>
  {/if}
{/if}

<style>
  /* el selector ocupa lo que deja el botón de playlist (crece desde cero, así el botón no
     salta de línea) y él va al final, a la altura de su último renglón */
  .range-row {
    display: flex;
    align-items: flex-end;
    gap: 0.25rem;
  }
  .range-row :global(.time-range-selector) {
    flex: 1 1 0;
    min-width: 0;
  }

  .chart-card {
    position: relative;
  }

  /* el spinner de la página siguiente, centrado */
  .scroll-sentinel {
    display: flex;
    justify-content: center;
  }

  .chart-controls {
    position: absolute;
    top: 0.5rem;
    right: 0.5rem;
    z-index: 1;
    display: flex;
    gap: 0.35rem;
    align-items: center;
  }

  .chart-count-select {
    background: var(--bg);
    color: var(--text-muted);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0.2rem 0.4rem;
    font-size: var(--fs-xs);
    font-family: inherit;
    cursor: pointer;
  }
  /* esta clase gana al anti-zoom de base.css: en táctil, el suelo sin zoom de ios */
  @media (hover: none) {
    .chart-count-select { font-size: var(--fs-input-touch); }
  }

  .chart-count-select:hover {
    color: var(--text);
  }

  .chart-mode-toggle {
    display: flex;
    gap: 0.15rem;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 0.15rem;
  }

  .chart-mode-toggle button {
    padding: 0.15rem 0.5rem;
    border-radius: calc(var(--radius) - 2px);
    border: none;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    font-size: var(--fs-xs);
  }

  .chart-mode-toggle button.active {
    background: var(--accent);
    color: var(--on-accent);
  }

  .vel-loading {
    display: flex;
    justify-content: center;
    align-items: center;
    min-height: 380px;
  }

  .vel-hidden-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    padding: 0.5rem 0.75rem 0.25rem;
    font-size: var(--fs-sm);
  }

  .vel-hidden-label {
    color: var(--text-muted);
  }

  .vel-hidden-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.15rem 0.5rem 0.15rem 0.3rem;
    border-radius: var(--radius);
    border: 1px solid var(--border);
    border-left-width: 3px;
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    font-size: var(--fs-sm);
    font-family: inherit;
    transition: color 0.05s, border-color 0.05s, background 0.05s;
  }

  .vel-hidden-chip:hover {
    color: var(--text);
    background: var(--fg-a03);
  }

  .vel-hidden-cover {
    width: 18px;
    height: 18px;
    border-radius: 2px;
    object-fit: cover;
    flex-shrink: 0;
  }

  .vel-hidden-cover--round {
    border-radius: 50%;
  }

  .vel-hidden-cover--placeholder {
    background: var(--bg-placeholder);
    display: inline-block;
  }
</style>
