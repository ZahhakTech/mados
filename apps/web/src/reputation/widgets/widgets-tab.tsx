// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Badge, Button, Icon, Notice, Skeleton, cn } from '@mados/ui';
import { Code, Monitor, Smartphone } from 'lucide-react';
import type { TemplateCard } from '@mados/shared/templates';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApi, useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import { errorOf, useAct } from '../../money/common.tsx';
import type { PreviewDevice } from '../../shared/templates/registry.ts';
import { TemplatePickerButton } from '../../shared/templates/template-picker.tsx';
import { LayoutThumb, SavedTiles, Segmented, TemplateTiles } from './browse-panel.tsx';
import { EmbedDialog, SaveDialog } from './dialogs.tsx';
import { EditorPanel } from './editor-panel.tsx';
import { PreviewFrame, previewSrc, type PreviewMessage } from './preview-frame.tsx';
import { WIDGET_READS, draftOfTemplate, draftOfWidget, webLink, type Draft, type PreviewInput, type ReviewWidget } from './types.ts';

type Selected = { kind: 'widget' | 'template'; id: string } | null;

function useSettled<T>(value: T, ms: number): T {
  const key = JSON.stringify(value);
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(JSON.parse(key) as T), ms);
    return () => window.clearTimeout(timer);
  }, [key, ms]);
  return settled;
}

export function ReviewWidgetsTab() {
  const { t } = useApp();
  const api = useApi();
  const act = useAct();
  const list = useToolQuery('review-widgets.list', {});
  const templatesQuery = useToolQuery('review-widgets.templates.list', {});
  const sourcesQuery = useToolQuery('review-sources.list', {});
  const widgets = useMemo(() => list.data?.widgets ?? [], [list.data]);
  const templates = useMemo(() => templatesQuery.data?.templates ?? [], [templatesQuery.data]);
  const themes = templatesQuery.data?.themes;
  const sources = useMemo(() => sourcesQuery.data?.sources ?? [], [sourcesQuery.data]);
  const connected = useMemo(() => sources.filter((s) => s.status !== 'disconnected').map((s) => s.id), [sources]);

  const [panel, setPanel] = useState<'saved' | 'templates'>('saved');
  const [selected, setSelected] = useState<Selected>(null);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [embedFor, setEmbedFor] = useState<string | null | undefined>(undefined);
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [summarising, setSummarising] = useState(false);

  useEffect(() => {
    if (selected !== null || list.data === undefined || templatesQuery.data === undefined) return;
    const first = widgets.find((w) => w.isDefault) ?? widgets[0];
    if (first) setSelected({ kind: 'widget', id: first.id });
    else if (templates[0]) {
      setSelected({ kind: 'template', id: templates[0].id });
      setPanel('templates');
    }
  }, [selected, list.data, templatesQuery.data, widgets, templates]);

  const selectedWidget = selected?.kind === 'widget' ? (widgets.find((w) => w.id === selected.id) ?? null) : null;
  const selectedTemplate = selected?.kind === 'template' ? (templates.find((x) => x.id === selected.id) ?? null) : null;
  const editedWidget = editing?.id ? (widgets.find((w) => w.id === editing.id) ?? null) : null;
  const shown = useMemo<Draft | null>(
    () => editing ?? (selectedWidget ? draftOfWidget(selectedWidget) : selectedTemplate ? draftOfTemplate(selectedTemplate, connected, selectedTemplate.name, false) : null),
    [editing, selectedWidget, selectedTemplate, connected],
  );

  const previewInput: PreviewInput | null =
    shown === null
      ? null
      : {
          sourceIds: shown.sourceIds,
          handReviews: shown.handReviews,
          videos: shown.videos,
          minRating: shown.minRating,
          maxReviews: shown.maxReviews,
          reviewType: shown.design.reviewType,
          excludeEmpty: shown.design.excludeEmpty,
        };
  const settled = useSettled(previewInput, 300);
  const preview = useToolQuery('review-widgets.preview', settled);

  const messageOf = useCallback(
    (draft: Draft, asTemplate: boolean): PreviewMessage | null => {
      if (preview.data === undefined && preview.error === null) return null;
      const data = preview.data;
      const sample = t('reputation.widget.sampleSummary');
      const summary = asTemplate ? sample : !draft.aiSummary ? null : ((draft.id ? widgets.find((w) => w.id === draft.id)?.summary : null) ?? sample);
      return {
        name: draft.name,
        layout: draft.layout,
        summary,
        averageRating: data?.averageRating ?? null,
        reviewCount: data?.reviewCount ?? 0,
        reviews: data?.reviews ?? [],
        videos: data?.videos ?? [],
        design: draft.design,
        brandName: data?.brandName ?? null,
        writeReviewUrl: webLink(draft.design.writeReviewUrl) ?? data?.writeReviewUrl ?? null,
      };
    },
    [preview.data, preview.error, widgets, t],
  );
  const message: PreviewMessage | null = useMemo(() => (shown === null ? null : messageOf(shown, shown.id === null && editing === null)), [shown, editing, messageOf]);
  const templatePreview = (card: TemplateCard, device: PreviewDevice) => {
    const tpl = templates.find((x) => x.id === card.id);
    const drawn = tpl ? messageOf(draftOfTemplate(tpl, connected, tpl.name, false), true) : null;
    if (templatesQuery.error && !templatesQuery.data) return <Notice tone="danger" title={t('templates.preview.error')} description={templatesQuery.error.message} className="w-full self-start" />;
    return templatesQuery.data && drawn ? <PreviewFrame src={previewSrc(templatesQuery.data.previewUrl)} message={drawn} device={device === 'phone' ? 'mobile' : 'desktop'} /> : <Skeleton className="h-80 w-full" />;
  };

  const sampled = message !== null && message.reviews.length === 0 && message.videos.length === 0 && shown?.design.reviewType === 'reviews';

  const startNew = () => {
    const blank = templates.find((x) => x.id === 'bright-list') ?? templates[0];
    if (!blank) return;
    setEditing(draftOfTemplate(blank, connected, t('reputation.widget.newName'), widgets.length === 0));
  };
  const startEdit = () => {
    if (selectedWidget) setEditing(draftOfWidget(selectedWidget));
    else if (selectedTemplate) setEditing(draftOfTemplate(selectedTemplate, connected, selectedTemplate.name, widgets.length === 0));
  };

  const save = async (name: string, isDefault: boolean) => {
    if (editing === null) return;
    setSaving(true);
    setSaveError(null);
    const onError = (e: { message: string }) => {
      setSaveError(e.message);
      return true;
    };
    const fields = {
      name,
      sourceIds: editing.sourceIds,
      handReviews: editing.handReviews,
      videos: editing.videos,
      minRating: editing.minRating,
      maxReviews: editing.maxReviews,
      layout: editing.layout,
      aiSummary: editing.aiSummary,
      design: { ...editing.design, writeReviewUrl: editing.design.writeReviewUrl?.trim() ? editing.design.writeReviewUrl.trim() : null },
    };
    let saved: ReviewWidget | null;
    if (editing.id === null) {
      saved = await act({ tool: 'review-widgets.create', input: { ...fields, isDefault }, done: () => t('reputation.widget.savedDone'), refresh: WIDGET_READS, onError });
      if (saved && editing.status === 'published') saved = (await act({ tool: 'review-widgets.update', input: { id: saved.id, status: 'published' }, done: () => t('reputation.widget.publishedDone'), refresh: WIDGET_READS, onError })) ?? saved;
    } else {
      const before = widgets.find((w) => w.id === editing.id);
      saved = await act({
        tool: 'review-widgets.update',
        input: { id: editing.id, ...fields, status: editing.status, ...(before === undefined || before.isDefault !== isDefault ? { isDefault } : {}) },
        done: () => t('reputation.widget.savedDone'),
        refresh: WIDGET_READS,
        onError,
      });
    }
    setSaving(false);
    if (saved === null) return;
    setSaveOpen(false);
    setEditing(null);
    setPanel('saved');
    setSelected({ kind: 'widget', id: saved.id });
  };

  const change = (w: ReviewWidget, input: { isDefault?: boolean; status?: 'draft' | 'published' }, done: string) => void act({ tool: 'review-widgets.update', input: { id: w.id, ...input }, done: () => done, refresh: WIDGET_READS });

  const summarise = async () => {
    if (editing === null || editedWidget === null) return;
    setSummarising(true);
    try {
      if (editing.design.summaryType !== editedWidget.design.summaryType) await api.change('review-widgets.update', { id: editedWidget.id, design: { summaryType: editing.design.summaryType } });
      await act({ tool: 'review-widgets.summary.refresh', input: { id: editedWidget.id }, done: () => t('reputation.widget.summaryDone'), refresh: WIDGET_READS, undoable: false });
    } catch (caught) {
      setSaveError(errorOf(caught).message);
    } finally {
      setSummarising(false);
    }
  };

  const pill = (
    <div className="absolute end-4 top-4 z-10 flex items-center gap-0.5 rounded-lg border border-border bg-surface p-1 shadow-card" data-testid="widget-pill">
      <Button size="icon-sm" variant={device === 'mobile' ? 'secondary' : 'ghost'} aria-pressed={device === 'mobile'} aria-label={device === 'mobile' ? t('reputation.widget.computerPreview') : t('reputation.widget.phonePreview')} onClick={() => setDevice(device === 'mobile' ? 'desktop' : 'mobile')} data-testid="widget-phone">
        <Icon icon={device === 'mobile' ? Monitor : Smartphone} size="sm" />
      </Button>
      <span className="h-5 w-px bg-border" aria-hidden />
      <Button size="icon-sm" variant="ghost" aria-label={t('reputation.widget.embedCode')} onClick={() => setEmbedFor(editing?.id ?? selectedWidget?.id ?? null)} data-testid="widget-embed">
        <Icon icon={Code} size="sm" />
      </Button>
    </div>
  );

  return (
    <div className="flex min-h-full flex-col lg:flex-row" data-testid="review-widgets">
      <section className="relative min-w-0 flex-1 bg-surface-subtle" aria-label={t('reputation.widget.preview')}>
        {pill}
        {sampled ? (
          <Badge tone="warning" className="absolute start-4 top-4 z-10" data-testid="widget-preview-sample">
            {t('reputation.widget.sampleMark')}
          </Badge>
        ) : null}
        <div className={cn('pt-24 pb-10', device === 'mobile' && 'px-4')}>
          {templatesQuery.data && message ? <PreviewFrame src={previewSrc(templatesQuery.data.previewUrl)} message={message} device={device} /> : <Skeleton className="mx-6 h-80" />}
        </div>
      </section>

      <aside className="flex w-full shrink-0 flex-col border-border bg-surface max-lg:border-t lg:min-h-dvh lg:w-137 lg:border-s-2" aria-label={t('reputation.widget.panel')}>
        <div className="flex flex-1 flex-col gap-3 px-4 py-2">
          {list.error ? <Notice tone="danger" title={t('reputation.widget.loadFailed')} description={list.error.message} /> : null}
          {editing ? (
            <EditorPanel
              draft={editing}
              sample={sampled}
              onChange={setEditing}
              sources={sources.map((s) => ({ id: s.id, siteLabel: s.siteLabel, name: s.name }))}
              themes={themes}
              saved={editedWidget}
              summarising={summarising}
              onSummarise={() => void summarise()}
            />
          ) : (
            <>
              <Segmented
                value={panel}
                onChange={setPanel}
                label={t('reputation.widget.panel')}
                testId="widget-panel"
                options={[
                  { value: 'saved', label: t('reputation.widget.saved') },
                  { value: 'templates', label: t('reputation.widget.templates') },
                ]}
              />
              {list.loading || templatesQuery.loading ? (
                <div className="grid grid-cols-2 gap-3">
                  <Skeleton className="h-40" />
                  <Skeleton className="h-40" />
                </div>
              ) : panel === 'saved' ? (
                <SavedTiles
                  widgets={widgets}
                  selectedId={selected?.kind === 'widget' ? selected.id : null}
                  themes={themes}
                  onSelect={(w) => setSelected({ kind: 'widget', id: w.id })}
                  onCreate={startNew}
                  onEdit={(w) => {
                    setSelected({ kind: 'widget', id: w.id });
                    setEditing(draftOfWidget(w));
                  }}
                  onDefault={(w) => change(w, { isDefault: true }, t('reputation.widget.defaultDone'))}
                  onPublish={(w, status) => change(w, { status }, status === 'published' ? t('reputation.widget.publishedDone') : t('reputation.widget.unpublishedDone'))}
                  onEmbed={(w) => setEmbedFor(w.id)}
                  onDelete={(w) => {
                    if (selected?.id === w.id) setSelected(null);
                    void act({ tool: 'review-widgets.delete', input: { id: w.id }, done: () => t('reputation.widget.deleted'), refresh: WIDGET_READS });
                  }}
                />
              ) : (
                <div className="flex flex-col gap-3">
                  <TemplatePickerButton
                    type="review-widget"
                    label={t('templates.picker.browse')}
                    size="sm"
                    preview={templatePreview}
                    previewDevices={['desktop', 'phone']}
                    art={(card) => {
                      const tpl = templates.find((x) => x.id === card.id);
                      return tpl ? (
                        <span className="flex aspect-video w-full items-center justify-center bg-surface-subtle p-4">
                          <LayoutThumb layout={tpl.layout} colors={tpl.design.theme === 'custom' || themes === undefined ? tpl.design.colors : themes[tpl.design.theme]} />
                        </span>
                      ) : null;
                    }}
                    onChoose={(card) => setSelected({ kind: 'template', id: card.id })}
                    testId="widget-templates-library"
                  />
                  <TemplateTiles templates={templates} selectedId={selected?.kind === 'template' ? selected.id : null} themes={themes} onSelect={(x) => setSelected({ kind: 'template', id: x.id })} />
                </div>
              )}
            </>
          )}
        </div>
        <div className="sticky bottom-0 flex justify-end gap-2 border-t border-border bg-surface px-4 py-3">
          {editing ? (
            <>
              <Button
                onClick={() => {
                  setEditing(null);
                  setSaveError(null);
                }}
                data-testid="widget-cancel"
              >
                {t('reputation.widget.cancel')}
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  setSaveError(null);
                  setSaveOpen(true);
                }}
                data-testid="widget-save"
              >
                {t('reputation.widget.save')}
              </Button>
            </>
          ) : (
            <Button variant="primary" disabled={shown === null} onClick={startEdit} data-testid="widget-edit">
              {t('reputation.widget.edit')}
            </Button>
          )}
        </div>
        {saveError && !saveOpen ? (
          <div className="px-4 pb-3">
            <Notice tone="danger" title={saveError} />
          </div>
        ) : null}
      </aside>

      <SaveDialog open={saveOpen} name={editing?.name ?? ''} isDefault={editing?.isDefault ?? false} saving={saving} error={saveError} onCancel={() => setSaveOpen(false)} onSave={(name, isDefault) => void save(name, isDefault)} />
      <EmbedDialog
        open={embedFor !== undefined}
        widgets={widgets}
        chosenId={embedFor ?? null}
        onChoose={(id) => setEmbedFor(id)}
        onClose={() => setEmbedFor(undefined)}
        onPublish={(w) => change(w, { status: 'published' }, t('reputation.widget.publishedDone'))}
      />
    </div>
  );
}
