import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { IRoomEvent, WidgetApi, WidgetApiToWidgetAction } from 'matrix-widget-api';
import { confirmIssueMerge, mergeIssueEdit } from '../features/issues/mergeIssueEdit';

// ── Types (must match eu.kiefte schema format used in IssueBoard.tsx) ──────────

type FieldType = 'text' | 'enum' | 'user' | 'date' | 'follow';

interface SchemaField {
  key: string;
  type: FieldType;
  label: string;
  required?: boolean;
  values?: string[];
  kanban_group?: boolean;
}

interface IssueSchema {
  fields: SchemaField[];
}

type IssueContent = Record<string, unknown> & { _deleted?: boolean; title?: string };

interface WidgetIssue {
  stateKey: string;
  eventId: string;
  content: IssueContent;
  sender: string;      // latest editor (last changed by)
  creatorId: string;   // original creator
  ts: number;
}

// emoji → set of sender user IDs
type ReactionMap = Map<string, Set<string>>;

export const DEFAULT_ISSUE_SCHEMA: IssueSchema = {
  fields: [
    { key: 'title', type: 'text', label: 'Title', required: true },
    {
      key: 'status',
      type: 'enum',
      label: 'Status',
      values: ['Backlog', 'To Do', 'In Progress', 'Done'],
      kanban_group: true,
    },
    { key: 'priority', type: 'enum', label: 'Priority', values: ['Low', 'Medium', 'High', 'Critical'] },
    { key: 'assignee', type: 'user', label: 'Assignee' },
    { key: 'due', type: 'date', label: 'Due Date' },
    { key: 'description', type: 'text', label: 'Description' },
  ],
};

// ── Styles ────────────────────────────────────────────────────────────────────

const s = {
  container: {
    display: 'flex',
    flexDirection: 'column' as const,
    height: '100%',
    overflow: 'hidden',
  },
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '8px 12px',
    borderBottom: '1px solid #e0e0e0',
    background: '#fafafa',
    flexShrink: 0,
    flexWrap: 'wrap' as const,
  },
  content: {
    flex: 1,
    overflow: 'auto',
    padding: '8px 0',
  },
  muted: { fontSize: 13, color: '#666' },
  btn: {
    padding: '4px 10px',
    borderRadius: 4,
    border: '1px solid #ccc',
    background: '#fff',
    cursor: 'pointer',
    fontSize: 13,
    lineHeight: '20px',
  },
  btnPrimary: {
    padding: '4px 10px',
    borderRadius: 4,
    border: '1px solid #1976d2',
    background: '#1976d2',
    color: '#fff',
    cursor: 'pointer',
    fontSize: 13,
    lineHeight: '20px',
    fontWeight: 600,
  },
  btnActive: {
    padding: '4px 10px',
    borderRadius: 4,
    border: '1px solid #1976d2',
    background: '#e3f0fd',
    color: '#1976d2',
    cursor: 'pointer',
    fontSize: 13,
    lineHeight: '20px',
  },
  btnDanger: {
    padding: '4px 10px',
    borderRadius: 4,
    border: '1px solid #d32f2f',
    background: '#fff',
    color: '#d32f2f',
    cursor: 'pointer',
    fontSize: 13,
    lineHeight: '20px',
  },
  centered: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    color: '#666',
  },
  overlay: {
    position: 'fixed' as const,
    inset: 0,
    background: 'rgba(0,0,0,0.4)',
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'center',
    zIndex: 1000,
    overflowY: 'auto' as const,
    padding: 24,
  },
  dialog: {
    background: '#fff',
    borderRadius: 6,
    boxShadow: '0 4px 24px rgba(0,0,0,0.18)',
    width: '100%',
    maxWidth: 520,
    display: 'flex',
    flexDirection: 'column' as const,
    maxHeight: '90vh',
  },
  dialogHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '12px 16px',
    borderBottom: '1px solid #e0e0e0',
    flexShrink: 0,
  },
  dialogBody: {
    padding: 16,
    overflowY: 'auto' as const,
    flex: 1,
  },
  dialogFooter: {
    display: 'flex',
    alignItems: 'center',
    padding: '10px 16px',
    borderTop: '1px solid #e0e0e0',
    flexShrink: 0,
    gap: 8,
  },
  input: {
    width: '100%',
    padding: '6px 8px',
    border: '1px solid #ccc',
    borderRadius: 4,
    fontSize: 14,
    fontFamily: 'inherit',
  },
  label: {
    display: 'block',
    fontWeight: 600,
    marginBottom: 4,
    fontSize: 13,
  },
  fieldGroup: { marginBottom: 12 },
  // List view
  table: {
    width: '100%',
    borderCollapse: 'collapse' as const,
    fontSize: 13,
  },
  th: {
    textAlign: 'left' as const,
    padding: '6px 12px',
    borderBottom: '1px solid #e0e0e0',
    color: '#555',
    fontWeight: 600,
    whiteSpace: 'nowrap' as const,
  },
  td: {
    padding: '6px 12px',
    borderBottom: '1px solid #f0f0f0',
    verticalAlign: 'top' as const,
    wordBreak: 'break-word' as const,
  },
  trHover: {
    cursor: 'pointer',
  },
  // Kanban
  kanbanScroll: {
    display: 'flex',
    gap: 12,
    padding: '0 12px 12px',
    overflowX: 'auto' as const,
    height: '100%',
    alignItems: 'flex-start',
  },
  kanbanCol: {
    flexShrink: 0,
    width: 220,
    background: '#f5f5f5',
    borderRadius: 6,
    display: 'flex',
    flexDirection: 'column' as const,
    maxHeight: '100%',
  },
  kanbanColHeader: {
    padding: '8px 12px',
    fontWeight: 600,
    fontSize: 13,
    borderBottom: '1px solid #e0e0e0',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  kanbanColBody: {
    padding: 8,
    overflowY: 'auto' as const,
    flex: 1,
    display: 'flex',
    flexDirection: 'column' as const,
    gap: 6,
  },
  kanbanCard: {
    background: '#fff',
    borderRadius: 4,
    padding: '8px 10px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.08)',
    cursor: 'pointer',
    border: '1px solid #e8e8e8',
    fontSize: 13,
  },
  kanbanTitle: {
    fontWeight: 600,
    marginBottom: 4,
    wordBreak: 'break-word' as const,
  },
  kanbanMeta: {
    color: '#777',
    fontSize: 12,
  },
};

// ── Utility helpers ───────────────────────────────────────────────────────────

function formatFieldValue(field: SchemaField, value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (field.type === 'date') {
    const d = new Date(String(value));
    return isNaN(d.getTime()) ? String(value) : d.toLocaleDateString();
  }
  return String(value);
}

function newIssueKey(): string {
  return `issue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function shortUserId(userId: string): string {
  // "@alice:server.com" → "alice"
  return userId.startsWith('@') ? userId.slice(1).split(':')[0] : userId;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Extract @user:server.com mentions from free text → m.mentions user_ids
function extractMentions(text: string): string[] {
  const found = text.match(/@[\w.-]+:[\w.:-]+/g) ?? [];
  return [...new Set(found)];
}

// ── Reaction bar ──────────────────────────────────────────────────────────────

const QUICK_REACTIONS = ['👍', '👎', '❤️', '🎉'];

interface ReactionBarProps {
  reactions: ReactionMap;
  currentUserId: string;
  onReact: (emoji: string) => void;
  compact?: boolean;
}

function ReactionBar({ reactions, currentUserId, onReact, compact }: ReactionBarProps) {
  if (reactions.size === 0 && !compact) return null;

  const entries = [...reactions.entries()].sort((a, b) => b[1].size - a[1].size);

  return (
    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: compact ? 0 : 4 }}>
      {entries.map(([emoji, senders]) => {
        const mine = senders.has(currentUserId);
        return (
          <button
            key={emoji}
            onClick={() => onReact(emoji)}
            title={[...senders].map(shortUserId).join(', ')}
            style={{
              fontSize: 12,
              padding: '1px 6px',
              borderRadius: 10,
              border: mine ? '1px solid #1976d2' : '1px solid #e0e0e0',
              background: mine ? '#e3f0fd' : '#fafafa',
              color: mine ? '#1976d2' : 'inherit',
              cursor: 'pointer',
              lineHeight: '18px',
              fontFamily: 'inherit',
            }}
          >
            {emoji} {senders.size}
          </button>
        );
      })}
      {!compact && QUICK_REACTIONS.filter(e => !reactions.has(e)).map(emoji => (
        <button
          key={emoji}
          onClick={() => onReact(emoji)}
          title={`React with ${emoji}`}
          style={{
            fontSize: 12,
            padding: '1px 6px',
            borderRadius: 10,
            border: '1px dashed #ccc',
            background: 'transparent',
            color: '#999',
            cursor: 'pointer',
            lineHeight: '18px',
            fontFamily: 'inherit',
          }}
        >
          {emoji}
        </button>
      ))}
    </div>
  );
}

// ── Issue activity (count badge) ──────────────────────────────────────────────

interface ActivityBadgeProps {
  reactions: ReactionMap;
  commentCount: number;
}

function ActivityBadge({ reactions, commentCount }: ActivityBadgeProps) {
  const parts: string[] = [];

  // Show up to 3 emoji reaction groups (most popular first)
  const sorted = [...reactions.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 3);
  for (const [emoji, senders] of sorted) {
    parts.push(`${emoji}${senders.size}`);
  }
  if (commentCount > 0) parts.push(`💬${commentCount}`);

  if (parts.length === 0) return null;
  return (
    <span style={{ fontSize: 11, color: '#666', whiteSpace: 'nowrap' }}>
      {parts.join(' ')}
    </span>
  );
}

// ── Schema editor ────────────────────────────────────────────────────────────

interface DraftField extends SchemaField { _enumRaw: string; }

function fieldToDraft(f: SchemaField): DraftField { return { ...f, _enumRaw: f.values?.join(', ') ?? '' }; }
function draftToField(d: DraftField): SchemaField {
  const { _enumRaw, ...field } = d;
  if (field.type === 'enum') {
    field.values = _enumRaw.split(',').map(v => v.trim()).filter(Boolean);
  } else {
    delete field.values;
    delete field.kanban_group;
  }
  return field;
}

const TYPE_LABELS: Record<FieldType, string> = { text: 'Text', enum: 'Choice', user: 'User', date: 'Date', follow: 'Follow' };

function SchemaEditor({ initial, onSave, onCancel, titleText }: {
  initial: IssueSchema;
  onSave: (schema: IssueSchema) => Promise<void>;
  onCancel: () => void;
  titleText?: string;
}) {
  const [fields, setFields] = React.useState<DraftField[]>(() => initial.fields.map(fieldToDraft));
  const [selectedKey, setSelectedKey] = React.useState<string | null>(initial.fields[0]?.key ?? null);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  const selected = fields.find(f => f.key === selectedKey) ?? null;

  const updateField = (key: string, patch: Partial<DraftField>) =>
    setFields(fs => fs.map(f => f.key === key ? { ...f, ...patch } : f));

  const removeField = (key: string) => {
    setFields(fs => {
      const next = fs.filter(f => f.key !== key);
      if (selectedKey === key) setSelectedKey(next[0]?.key ?? null);
      return next;
    });
  };

  const addField = () => {
    const newKey = newIssueKey();
    setFields(fs => [...fs, { key: newKey, type: 'text', label: '', _enumRaw: '' }]);
    setSelectedKey(newKey);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({ fields: fields.map(draftToField) });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save');
      setSaving(false);
    }
  };

  const sidebarStyle: React.CSSProperties = {
    width: 160, flexShrink: 0, borderRight: '1px solid #e0e0e0', display: 'flex', flexDirection: 'column',
    overflow: 'hidden',
  };
  const editorStyle: React.CSSProperties = {
    flex: 1, display: 'flex', flexDirection: 'column', overflow: 'auto', padding: 16, gap: 12,
  };
  const fieldBtnStyle = (active: boolean): React.CSSProperties => ({
    display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2,
    padding: '6px 10px', border: '1px solid ' + (active ? '#1976d2' : 'transparent'),
    background: active ? '#e3f0fd' : 'transparent', borderRadius: 4, cursor: 'pointer',
    textAlign: 'left', width: '100%', fontFamily: 'inherit', fontSize: 13,
    color: active ? '#1976d2' : 'inherit',
  });

  return (
    <div style={s.overlay} role="dialog" aria-modal="true" aria-label="Edit issue tracker schema">
      <div style={{ ...s.dialog, maxWidth: 580 }}>
        <div style={s.dialogHeader}>
          <strong>{titleText ?? 'Configure Issue Tracker Schema'}</strong>
          <button onClick={onCancel} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, lineHeight: 1 }} aria-label="Close">×</button>
        </div>
        <form onSubmit={handleSave} id="schema-editor-form" style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
          <div style={{ display: 'flex', flex: 1, overflow: 'hidden', minHeight: 280, maxHeight: '55vh' }}>
            {/* Field list sidebar */}
            <div style={sidebarStyle}>
              <div style={{ flex: 1, overflowY: 'auto', padding: '8px 6px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                {fields.map((f, idx) => (
                  <button key={f.key} type="button" onClick={() => setSelectedKey(f.key)} style={fieldBtnStyle(f.key === selectedKey)}>
                    <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', width: '100%' }}>
                      {f.label || `Field ${idx + 1}`}
                    </span>
                    <span style={{ fontSize: 11, color: '#888' }}>{TYPE_LABELS[f.type] ?? f.type}</span>
                  </button>
                ))}
              </div>
              <div style={{ padding: '6px 8px', borderTop: '1px solid #e0e0e0' }}>
                <button type="button" onClick={addField} style={{ ...s.btn, width: '100%', fontSize: 12 }}>+ Add Field</button>
              </div>
            </div>
            {/* Field editor */}
            {selected ? (
              <div style={editorStyle}>
                <div style={{ display: 'flex', gap: 10 }}>
                  <div style={{ flex: 1 }}>
                    <label style={s.label} htmlFor={`sf-label-${selected.key}`}>Label</label>
                    <input id={`sf-label-${selected.key}`} type="text" required style={s.input} value={selected.label}
                      placeholder="e.g. Status"
                      onChange={e => updateField(selected.key, { label: e.target.value })} />
                  </div>
                  <div style={{ width: 110, flexShrink: 0 }}>
                    <label style={s.label} htmlFor={`sf-type-${selected.key}`}>Type</label>
                    <select id={`sf-type-${selected.key}`} style={s.input} value={selected.type}
                      onChange={e => updateField(selected.key, { type: e.target.value as FieldType })}>
                      <option value="text">Text</option>
                      <option value="enum">Choice</option>
                      <option value="user">User</option>
                      <option value="date">Date</option>
                      <option value="follow">Follow</option>
                    </select>
                  </div>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                  <input type="checkbox" checked={!!selected.required}
                    onChange={e => updateField(selected.key, { required: e.target.checked || undefined })} />
                  Required
                </label>
                {selected.type === 'enum' && (
                  <div>
                    <label style={s.label} htmlFor={`sf-vals-${selected.key}`}>Choices (comma-separated)</label>
                    <input id={`sf-vals-${selected.key}`} type="text" style={s.input} value={selected._enumRaw}
                      placeholder="e.g. To Do, In Progress, Done"
                      onChange={e => updateField(selected.key, { _enumRaw: e.target.value })} />
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, marginTop: 8 }}>
                      <input type="checkbox" checked={!!selected.kanban_group}
                        onChange={e => updateField(selected.key, { kanban_group: e.target.checked || undefined })} />
                      Default kanban grouping field
                    </label>
                  </div>
                )}
                <div style={{ marginTop: 'auto', paddingTop: 8 }}>
                  <button type="button" style={s.btnDanger} onClick={() => removeField(selected.key)}>
                    Remove Field
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ ...editorStyle, alignItems: 'center', justifyContent: 'center', color: '#999' }}>
                Add a field or select one to edit
              </div>
            )}
          </div>
        </form>
        <div style={s.dialogFooter}>
          {saveError && <span style={{ color: '#d32f2f', flex: 1, fontSize: 13 }}>{saveError}</span>}
          <button type="button" style={s.btn} onClick={onCancel}>Cancel</button>
          <button type="submit" form="schema-editor-form" style={s.btnPrimary} disabled={saving}>
            {saving ? 'Saving…' : 'Save Schema'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Issue form ────────────────────────────────────────────────────────────────

interface IssueFormProps {
  schema: IssueSchema;
  initial: IssueContent;
  isNew: boolean;
  canDelete: boolean;
  issueKey: string | null;
  creatorId?: string;
  lastChangedById?: string;
  reactions: ReactionMap;
  comments: IRoomEvent[];
  currentUserId: string;
  onSave: (content: IssueContent) => Promise<void>;
  onDelete: (() => Promise<void>) | undefined;
  onCancel: () => void;
  onReact: (emoji: string) => void;
  onComment: (text: string) => Promise<void>;
}

function IssueForm({
  schema, initial, isNew, canDelete, issueKey,
  creatorId, lastChangedById,
  reactions, comments, currentUserId,
  onSave, onDelete, onCancel, onReact, onComment,
}: IssueFormProps) {
  const [form, setForm] = useState<IssueContent>({ ...initial });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [commentText, setCommentText] = useState('');
  const [commentSending, setCommentSending] = useState(false);
  const firstInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null>(null);
  const commentsEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    (firstInputRef.current as HTMLElement | null)?.focus();
  }, []);

  // Scroll to bottom of comments when new ones arrive
  useEffect(() => {
    commentsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [comments.length]);

  const handleSave = async () => {
    setSaving(true);
    setErr('');
    try {
      await onSave(form);
    } catch (e) {
      setErr(String(e));
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete) return;
    setSaving(true);
    try {
      await onDelete();
    } catch (e) {
      setErr(String(e));
      setSaving(false);
    }
  };

  const handleSendComment = async () => {
    const text = commentText.trim();
    if (!text) return;
    setCommentSending(true);
    try {
      await onComment(text);
      setCommentText('');
    } catch (e) {
      setErr(String(e));
    } finally {
      setCommentSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') onCancel();
  };

  const handleCommentKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleSendComment();
    }
  };

  return (
    <div style={s.overlay} role="dialog" aria-modal="true" aria-label={isNew ? 'New issue' : 'Edit issue'} onKeyDown={handleKeyDown}>
      <div style={s.dialog}>
        <div style={s.dialogHeader}>
          <strong style={{ fontSize: 15 }}>{isNew ? 'New Issue' : 'Edit Issue'}</strong>
          <button onClick={onCancel} style={{ ...s.btn, border: 'none', background: 'none', fontSize: 18, padding: '0 4px' }} aria-label="Close">✕</button>
        </div>
        <div style={s.dialogBody}>
          {/* Creator / last changed metadata */}
          {!isNew && creatorId && (
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 8, fontSize: 12, color: '#777' }}>
              <span>Created by <strong>{shortUserId(creatorId)}</strong></span>
              {lastChangedById && lastChangedById !== creatorId && (
                <span>Last changed by <strong>{shortUserId(lastChangedById)}</strong></span>
              )}
            </div>
          )}
          {/* Form fields */}
          {schema.fields.map((field, idx) => {
            const val = String(form[field.key] ?? '');
            const commonProps = {
              id: `wf-${field.key}`,
              value: val,
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
                setForm(f => ({ ...f, [field.key]: e.target.value || undefined })),
              style: s.input,
              ref: idx === 0 ? (firstInputRef as React.RefObject<any>) : undefined,
            };
            return (
              <div key={field.key} style={s.fieldGroup}>
                <label htmlFor={`wf-${field.key}`} style={s.label}>
                  {field.label}
                  {field.required && <span style={{ color: '#d32f2f' }}> *</span>}
                </label>
                {field.type === 'enum' && field.values ? (
                  <select {...commonProps}>
                    <option value="">—</option>
                    {field.values.map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                ) : field.type === 'date' ? (
                  <input type="date" {...commonProps} />
                ) : field.key === 'description' ? (
                  <textarea {...commonProps} rows={4} style={{ ...s.input, resize: 'vertical', fontFamily: 'inherit' }} />
                ) : (
                  <input type="text" {...commonProps}
                    placeholder={field.type === 'user' ? '@user:server' : ''} />
                )}
              </div>
            );
          })}

          {/* Reactions (existing issues only) */}
          {!isNew && (
            <div style={{ marginBottom: 12 }}>
              <ReactionBar
                reactions={reactions}
                currentUserId={currentUserId}
                onReact={onReact}
              />
            </div>
          )}

          {/* Comments (existing issues only) */}
          {!isNew && (
            <div style={{ borderTop: '1px solid #e0e0e0', paddingTop: 12 }}>
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8, color: '#444' }}>
                Comments{comments.length > 0 ? ` (${comments.length})` : ''}
              </div>

              {comments.length === 0 && (
                <div style={{ fontSize: 12, color: '#999', marginBottom: 8 }}>No comments yet.</div>
              )}

              {comments.length > 0 && (
                <div style={{ maxHeight: 180, overflowY: 'auto', marginBottom: 8, paddingRight: 4 }}>
                  {comments.map(c => {
                    const body = String((c.content as Record<string, unknown>).body ?? '');
                    return (
                      <div key={c.event_id ?? c.origin_server_ts} style={{ marginBottom: 10 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 2 }}>
                          <span style={{ fontWeight: 600, fontSize: 12 }}>{shortUserId(c.sender)}</span>
                          <span style={{ color: '#aaa', fontSize: 11 }}>{formatTime(c.origin_server_ts)}</span>
                        </div>
                        <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.4 }}>
                          {body}
                        </div>
                      </div>
                    );
                  })}
                  <div ref={commentsEndRef} />
                </div>
              )}

              {/* New comment input */}
              <div style={{ display: 'flex', gap: 6, alignItems: 'flex-end' }}>
                <div style={{ flex: 1 }}>
                  <textarea
                    value={commentText}
                    onChange={e => setCommentText(e.target.value)}
                    onKeyDown={handleCommentKeyDown}
                    placeholder="Add a comment… (@user:server for mentions, Ctrl+Enter to send)"
                    aria-label="Add a comment"
                    rows={2}
                    style={{ ...s.input, resize: 'none', fontFamily: 'inherit' }}
                    disabled={commentSending}
                  />
                </div>
                <button
                  onClick={handleSendComment}
                  disabled={!commentText.trim() || commentSending}
                  style={{ ...s.btnPrimary, flexShrink: 0, alignSelf: 'flex-end' }}
                >
                  {commentSending ? '…' : 'Send'}
                </button>
              </div>
              <div style={{ fontSize: 11, color: '#aaa', marginTop: 3 }}>
                Use @user:server.com to mention someone
              </div>
            </div>
          )}

          {err && <div style={{ color: '#d32f2f', marginTop: 8, fontSize: 13 }}>{err}</div>}
        </div>
        <div style={s.dialogFooter}>
          {canDelete && onDelete && (
            <button onClick={handleDelete} disabled={saving} style={s.btnDanger}>Delete</button>
          )}
          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
            <button onClick={onCancel} disabled={saving} style={s.btn}>Cancel</button>
            <button onClick={handleSave} disabled={saving} style={s.btnPrimary}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── List view ─────────────────────────────────────────────────────────────────

interface ListViewProps {
  issues: WidgetIssue[];
  schema: IssueSchema;
  reactionsByIssue: Map<string, ReactionMap>;
  commentCountByIssue: Map<string, number>;
  onEdit: ((issue: WidgetIssue) => void) | undefined;
}

function ListView({ issues, schema, reactionsByIssue, commentCountByIssue, onEdit }: ListViewProps) {
  // Show title + up to 3 other fields
  const displayFields = useMemo(() => {
    const titleField = schema.fields.find(f => f.key === 'title') ?? schema.fields[0];
    const rest = schema.fields.filter(f => f !== titleField).slice(0, 3);
    return titleField ? [titleField, ...rest] : rest;
  }, [schema]);

  const [hovered, setHovered] = useState<string | null>(null);

  if (issues.length === 0) {
    return (
      <div style={{ ...s.centered, flexDirection: 'column', gap: 8 }}>
        <span style={{ fontSize: 32 }}>📋</span>
        <span style={s.muted}>No issues yet</span>
      </div>
    );
  }

  return (
    <table style={s.table}>
      <thead>
        <tr>
          {displayFields.map(f => (
            <th key={f.key} style={s.th}>{f.label}</th>
          ))}
          <th style={{ ...s.th, width: 1 }} aria-label="Activity" />
        </tr>
      </thead>
      <tbody>
        {issues.map((issue) => (
          <tr
            key={issue.stateKey}
            onMouseEnter={() => setHovered(issue.stateKey)}
            onMouseLeave={() => setHovered(null)}
            style={{
              background: hovered === issue.stateKey ? '#f5f8ff' : undefined,
            }}
          >
            {displayFields.map((f, fi) => (
              <td key={f.key} style={s.td}>
                {fi === 0 && onEdit ? (
                  <button
                    onClick={() => onEdit(issue)}
                    style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', font: 'inherit', color: '#1976d2', textDecoration: 'underline', textAlign: 'left' }}
                    aria-label={`Open issue: ${String(issue.content[f.key] ?? '(untitled)')}`}
                  >
                    {formatFieldValue(f, issue.content[f.key]) || <span style={{ color: '#bbb' }}>—</span>}
                  </button>
                ) : (
                  formatFieldValue(f, issue.content[f.key]) || <span style={{ color: '#bbb' }}>—</span>
                )}
              </td>
            ))}
            <td style={{ ...s.td, whiteSpace: 'nowrap', paddingLeft: 4 }}>
              <ActivityBadge
                reactions={reactionsByIssue.get(issue.stateKey) ?? new Map()}
                commentCount={commentCountByIssue.get(issue.stateKey) ?? 0}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ── Kanban view ───────────────────────────────────────────────────────────────

interface KanbanViewProps {
  issues: WidgetIssue[];
  schema: IssueSchema;
  kanbanField: SchemaField;
  reactionsByIssue: Map<string, ReactionMap>;
  commentCountByIssue: Map<string, number>;
  onEdit: ((issue: WidgetIssue) => void) | undefined;
  hiddenColumns: Set<string>;
  onHideColumn: (label: string) => void;
}

function KanbanView({ issues, schema, kanbanField, reactionsByIssue, commentCountByIssue, onEdit, hiddenColumns, onHideColumn }: KanbanViewProps) {
  const titleField = schema.fields.find(f => f.key === 'title') ?? schema.fields[0];
  const metaFields = schema.fields.filter(f => f !== titleField && f !== kanbanField).slice(0, 2);

  const columns = useMemo(() => {
    const values = kanbanField.values ?? [];
    const withValue: Record<string, WidgetIssue[]> = Object.fromEntries(values.map(v => [v, []]));
    const unset: WidgetIssue[] = [];
    for (const issue of issues) {
      const v = String(issue.content[kanbanField.key] ?? '');
      if (v && withValue[v]) {
        withValue[v].push(issue);
      } else {
        unset.push(issue);
      }
    }
    const result: { label: string; issues: WidgetIssue[] }[] = values.map(v => ({ label: v, issues: withValue[v] }));
    if (unset.length > 0) result.push({ label: '(Unset)', issues: unset });
    return result;
  }, [issues, kanbanField]);

  const visibleColumns = columns.filter(col => !hiddenColumns.has(col.label));

  if (issues.length === 0) {
    return (
      <div style={{ ...s.centered, flexDirection: 'column', gap: 8 }}>
        <span style={{ fontSize: 32 }}>📋</span>
        <span style={s.muted}>No issues yet</span>
      </div>
    );
  }

  return (
    <div style={s.kanbanScroll}>
      {visibleColumns.map(col => (
        <div key={col.label} style={s.kanbanCol}>
          <div style={s.kanbanColHeader}>
            <span>{col.label}</span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ color: '#999', fontSize: 12 }}>{col.issues.length}</span>
              <button
                type="button"
                aria-label={'Hide ' + col.label + ' column'}
                onClick={() => onHideColumn(col.label)}
                style={{ background: 'transparent', border: 'none', cursor: 'pointer', padding: '0 2px',
                  color: 'inherit', opacity: 0.5, fontSize: '0.9em', lineHeight: 1 }}
              >✕</button>
            </span>
          </div>
          <div style={s.kanbanColBody}>
            {col.issues.map(issue => {
              const title = titleField ? String(issue.content[titleField.key] ?? '') || '(untitled)' : issue.stateKey;
              const issueReactions = reactionsByIssue.get(issue.stateKey) ?? new Map<string, Set<string>>();
              const commentCount = commentCountByIssue.get(issue.stateKey) ?? 0;
              return (
                <div
                  key={issue.stateKey}
                  style={s.kanbanCard}
                  onClick={() => onEdit?.(issue)}
                  role={onEdit ? 'button' : undefined}
                  tabIndex={onEdit ? 0 : undefined}
                  onKeyDown={onEdit ? (e) => { if (e.key === 'Enter' || e.key === ' ') onEdit(issue); } : undefined}
                  aria-label={title}
                >
                  <div style={s.kanbanTitle}>{title}</div>
                  {metaFields.map(f => {
                    const v = formatFieldValue(f, issue.content[f.key]);
                    if (!v) return null;
                    return (
                      <div key={f.key} style={s.kanbanMeta}>
                        {f.label}: {v}
                      </div>
                    );
                  })}
                  {(issueReactions.size > 0 || commentCount > 0) && (
                    <div style={{ marginTop: 6 }}>
                      <ActivityBadge reactions={issueReactions} commentCount={commentCount} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

// ── Main widget component ─────────────────────────────────────────────────────

interface Props {
  widgetApi: WidgetApi;
}

export function IssueBoardWidget({ widgetApi }: Props) {
  const [schema, setSchema] = useState<IssueSchema | null>(null);
  const [issues, setIssues] = useState<WidgetIssue[]>([]);
  const [canWrite, setCanWrite] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'list' | 'kanban'>('list');
  const [editing, setEditing] = useState<WidgetIssue | 'new' | null>(null);
  // Live issues for save-time merging (doSave must see edits that arrived after the form opened).
  const issuesRef = useRef(issues);
  issuesRef.current = issues;
  const [editingSchema, setEditingSchema] = useState(false);
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(new Set());
  const hideColumn = (label: string) => setHiddenColumns(prev => new Set([...prev, label]));
  const showColumn = (label: string) => setHiddenColumns(prev => { const next = new Set(prev); next.delete(label); return next; });

  // Timeline feed state
  const [comments, setComments] = useState<IRoomEvent[]>([]);
  const [reactions, setReactions] = useState<IRoomEvent[]>([]);

  const userId = useMemo(() => new URLSearchParams(window.location.search).get('userId') ?? '', []);

  // Load initial state on mount
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [schemaEvents, issueEvents, plEvents, commentEvents, reactionEvents, issueHistoryEvents] = await Promise.all([
          widgetApi.readStateEvents('eu.kiefte.issues.schema', 1),
          widgetApi.readStateEvents('eu.kiefte.issue', 10000),
          widgetApi.readStateEvents('m.room.power_levels', 1),
          (widgetApi as any).readRoomEvents('m.room.message', 2000).catch(() => [] as IRoomEvent[]),
          (widgetApi as any).readRoomEvents('m.reaction', 5000).catch(() => [] as IRoomEvent[]),
          (widgetApi as any).readRoomEvents('eu.kiefte.issue', 10000).catch(() => [] as IRoomEvent[]),
        ]);
        if (cancelled) return;

        // Build creatorId map: first sender per state key from timeline history
        const creatorMap = new Map<string, string>();
        for (const e of (issueHistoryEvents as IRoomEvent[]).sort((a, b) => a.origin_server_ts - b.origin_server_ts)) {
          if (e.state_key && !creatorMap.has(e.state_key)) creatorMap.set(e.state_key, e.sender);
        }

        const rawSchema = (schemaEvents[0]?.content as any);
        setSchema(rawSchema?.fields ? (rawSchema as IssueSchema) : null);

        setIssues(
          issueEvents
            .filter(e => e.state_key && !(e.content as any)?._deleted)
            .map(e => ({
              stateKey: e.state_key!,
              eventId: e.event_id ?? '',
              content: e.content as IssueContent,
              sender: e.sender,
              creatorId: creatorMap.get(e.state_key!) ?? e.sender,
              ts: e.origin_server_ts,
            }))
        );

        const pl = plEvents[0]?.content as any;
        if (pl && userId) {
          const userPL = (pl.users?.[userId] ?? pl.users_default ?? 0) as number;
          const stateDefault = (pl.state_default ?? 50) as number;
          setCanWrite(userPL >= stateDefault);
        } else {
          setCanWrite(true);
        }

        // Filter comments: only those tagged with eu.kiefte.issue_id
        setComments(
          (commentEvents as IRoomEvent[]).filter(
            e => (e.content as Record<string, unknown>)['eu.kiefte.issue_id']
          )
        );
        setReactions(reactionEvents as IRoomEvent[]);
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [widgetApi, userId]);

  // Live event updates from the host client
  useEffect(() => {
    const eventName = `action:${WidgetApiToWidgetAction.SendEvent}`;
    const handler = (actionEv: any) => {
      const event: IRoomEvent = actionEv?.detail?.data ?? actionEv;
      if (!event?.type) return;

      if (event.type === 'eu.kiefte.issues.schema') {
        const c = event.content as any;
        if (c?.fields) setSchema(c as IssueSchema);
      } else if (event.type === 'eu.kiefte.issue' && event.state_key) {
        const c = event.content as IssueContent;
        if (c?._deleted) {
          setIssues(prev => prev.filter(i => i.stateKey !== event.state_key));
        } else {
          setIssues(prev => {
            const existing = prev.find(i => i.stateKey === event.state_key!);
            const rest = prev.filter(i => i.stateKey !== event.state_key!);
            return [
              ...rest,
              {
                stateKey: event.state_key!,
                eventId: event.event_id ?? '',
                content: c,
                sender: event.sender,
                creatorId: existing?.creatorId ?? event.sender,
                ts: event.origin_server_ts,
              },
            ];
          });
        }
      } else if (event.type === 'm.reaction') {
        setReactions(prev => {
          // Deduplicate by event_id
          const filtered = event.event_id ? prev.filter(r => r.event_id !== event.event_id) : prev;
          return [...filtered, event];
        });
      } else if (
        event.type === 'm.room.message' &&
        (event.content as Record<string, unknown>)['eu.kiefte.issue_id']
      ) {
        setComments(prev => {
          const filtered = event.event_id ? prev.filter(c => c.event_id !== event.event_id) : prev;
          return [...filtered, event];
        });
      }
    };
    widgetApi.on(eventName, handler);
    return () => { widgetApi.off(eventName, handler); };
  }, [widgetApi]);

  // ── Computed aggregates ───────────────────────────────────────────────────

  // Map from issue eventId → stateKey (for reaction lookups)
  const eventIdToKey = useMemo(() => {
    const m = new Map<string, string>();
    for (const issue of issues) {
      if (issue.eventId) m.set(issue.eventId, issue.stateKey);
    }
    return m;
  }, [issues]);

  // stateKey → (emoji → Set<senderId>)
  const reactionsByIssue = useMemo(() => {
    const result = new Map<string, ReactionMap>();
    for (const r of reactions) {
      const rel = (r.content as any)?.['m.relates_to'];
      if (rel?.rel_type !== 'm.annotation' || !rel.event_id || !rel.key) continue;
      const key = eventIdToKey.get(rel.event_id);
      if (!key) continue;
      if (!result.has(key)) result.set(key, new Map());
      const byEmoji = result.get(key)!;
      if (!byEmoji.has(rel.key)) byEmoji.set(rel.key, new Set());
      byEmoji.get(rel.key)!.add(r.sender);
    }
    return result;
  }, [reactions, eventIdToKey]);

  // stateKey → comment count
  const commentCountByIssue = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of comments) {
      const key = (c.content as Record<string, unknown>)['eu.kiefte.issue_id'] as string;
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [comments]);

  // Comments for the currently-edited issue
  const editingComments = useMemo(() => {
    const key = editing !== null && editing !== 'new' ? editing.stateKey : null;
    if (!key) return [];
    return comments
      .filter(c => (c.content as Record<string, unknown>)['eu.kiefte.issue_id'] === key)
      .sort((a, b) => a.origin_server_ts - b.origin_server_ts);
  }, [comments, editing]);

  // ── Callbacks ─────────────────────────────────────────────────────────────

  const doSave = useCallback(async (stateKey: string, formContent: IssueContent, base?: WidgetIssue) => {
    // Merge with the room's current version (audit 2026-11-08: the form's snapshot overwrote
    // others' changes), and send BEFORE updating the board: the optimistic update and close came
    // first, so a refused or failed save looked saved.
    let content = formContent;
    if (base) {
      const live = issuesRef.current.find(i => i.stateKey === stateKey);
      // Deleted issues are dropped from the list: gone here means deleted meanwhile.
      const theirs = live ? live.content : { _deleted: true };
      const { merged, conflicts } = mergeIssueEdit(base.content, formContent, theirs);
      confirmIssueMerge(schema, conflicts, theirs, merged);
      content = merged as IssueContent;
    }
    const sent = await widgetApi.sendStateEvent('eu.kiefte.issue', stateKey, content) as { event_id?: string } | undefined;
    setIssues(prev => {
      const existing = prev.find(i => i.stateKey === stateKey);
      const rest = prev.filter(i => i.stateKey !== stateKey);
      // Preserve the original creator on edit; a brand-new issue's creator is us.
      return [
        ...rest,
        {
          stateKey,
          eventId: sent?.event_id || existing?.eventId || '',
          content,
          sender: userId,
          creatorId: existing?.creatorId ?? userId,
          ts: Date.now(),
        },
      ];
    });
    setEditing(null);
  }, [widgetApi, userId, schema]);

  const doDelete = useCallback(async (stateKey: string) => {
    await widgetApi.sendStateEvent('eu.kiefte.issue', stateKey, { _deleted: true });
    setIssues(prev => prev.filter(i => i.stateKey !== stateKey));
    setEditing(null);
  }, [widgetApi]);

  const doSaveSchema = useCallback(async (newSchema: IssueSchema) => {
    await widgetApi.sendStateEvent('eu.kiefte.issues.schema', '', newSchema);
    setSchema(newSchema);
    setEditingSchema(false);
  }, [widgetApi]);

  const doComment = useCallback(async (issueKey: string, text: string) => {
    const mentioned = extractMentions(text);
    const content: Record<string, unknown> = {
      msgtype: 'm.text',
      body: text,
      'eu.kiefte.issue_id': issueKey,
    };
    if (mentioned.length > 0) {
      content['m.mentions'] = { user_ids: mentioned };
    }
    const tempId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    // Optimistic local update so the comment appears immediately
    const tempEvent: IRoomEvent = {
      event_id: tempId,
      type: 'm.room.message',
      sender: userId,
      origin_server_ts: Date.now(),
      content: content as any,
      room_id: '',
      unsigned: {},
    };
    setComments(prev => [...prev, tempEvent]);
    try {
      const sent = await (widgetApi as any).sendRoomEvent('m.room.message', content) as { event_id?: string } | undefined;
      if (sent?.event_id) {
        const realId = sent.event_id;
        setComments(prev => {
          const alreadyEchoed = prev.some(e => e.event_id === realId);
          if (alreadyEchoed) return prev.filter(e => e.event_id !== tempId);
          return prev.map(e => (e.event_id === tempId ? { ...e, event_id: realId } : e));
        });
      }
    } catch (err) {
      setComments(prev => prev.filter(e => e.event_id !== tempId));
      throw err;
    }
  }, [widgetApi, userId]);

  const doReact = useCallback(async (issueKey: string, emoji: string) => {
    const issue = issues.find(i => i.stateKey === issueKey);
    if (!issue?.eventId) return;
    const content = {
      'm.relates_to': { rel_type: 'm.annotation', event_id: issue.eventId, key: emoji },
    };
    await (widgetApi as any).sendRoomEvent('m.reaction', content);
  }, [widgetApi, issues]);

  // ── Render ────────────────────────────────────────────────────────────────

  const activeIssues = useMemo(
    () => issues.filter(i => !i.content._deleted).sort((a, b) => b.ts - a.ts),
    [issues]
  );

  const editingIssue = editing !== null && editing !== 'new' ? editing : null;
  const editingContent = editingIssue?.content ?? ({} as IssueContent);
  const editingKey = editingIssue?.stateKey ?? null;

  if (loading) return <div style={s.centered}>Loading…</div>;
  if (error) {
    return (
      <div style={{ ...s.centered, flexDirection: 'column', gap: 12, padding: 24, textAlign: 'center' }}>
        <div style={{ color: '#d32f2f' }}>Failed to load issues</div>
        <div style={{ ...s.muted, fontSize: 12, maxWidth: 320, wordBreak: 'break-all' }}>{error}</div>
        <div style={s.muted}>
          Make sure this client supports MSC2762 widget state event capabilities.
        </div>
      </div>
    );
  }

  if (!schema) {
    if (!canWrite) {
      return (
        <div style={{ ...s.centered, flexDirection: 'column', gap: 8, padding: 24, textAlign: 'center' }}>
          <span style={{ fontSize: 32 }}>📋</span>
          <div style={{ fontWeight: 600 }}>Issue Tracker Not Set Up</div>
          <div style={s.muted}>Ask a room admin to initialize the issue tracker.</div>
        </div>
      );
    }
    return (
      <SchemaEditor
        initial={DEFAULT_ISSUE_SCHEMA}
        titleText="Initialize Issue Tracker"
        onSave={doSaveSchema}
        onCancel={() => {}}
      />
    );
  }

  const effectiveSchema = schema;
  const kanbanField = effectiveSchema.fields.find(f => f.kanban_group && f.type === 'enum');

  return (
    <div style={s.container}>
      {/* Toolbar */}
      <div style={s.toolbar} role="toolbar" aria-label="Issue tracker controls">
        <span style={s.muted}>
          {activeIssues.length} {activeIssues.length === 1 ? 'issue' : 'issues'}
        </span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' }}>
          {kanbanField && (
            <>
              <button
                onClick={() => setView('list')}
                style={view === 'list' ? s.btnActive : s.btn}
                aria-pressed={view === 'list'}
              >
                List
              </button>
              <button
                onClick={() => setView('kanban')}
                style={view === 'kanban' ? s.btnActive : s.btn}
                aria-pressed={view === 'kanban'}
              >
                Kanban
              </button>
              {view === 'kanban' && hiddenColumns.size > 0 && [...hiddenColumns].map(label => (
                <button key={label} onClick={() => showColumn(label)} style={s.btn} aria-label={'Show ' + label + ' column'}>
                  {label}
                </button>
              ))}
            </>
          )}
          {canWrite && (
            <button onClick={() => setEditingSchema(true)} style={s.btn} aria-label="Edit issue tracker schema">
              ⚙ Schema
            </button>
          )}
          {canWrite && (
            <button onClick={() => setEditing('new')} style={s.btnPrimary} aria-label="New issue" aria-keyshortcuts="n">
              + New Issue
            </button>
          )}
        </div>
      </div>

      {/* Main content */}
      <div style={s.content}>
        {view === 'kanban' && kanbanField ? (
          <KanbanView
            issues={activeIssues}
            schema={effectiveSchema}
            kanbanField={kanbanField}
            reactionsByIssue={reactionsByIssue}
            commentCountByIssue={commentCountByIssue}
            onEdit={canWrite ? setEditing : undefined}
            hiddenColumns={hiddenColumns}
            onHideColumn={hideColumn}
          />
        ) : (
          <ListView
            issues={activeIssues}
            schema={effectiveSchema}
            reactionsByIssue={reactionsByIssue}
            commentCountByIssue={commentCountByIssue}
            onEdit={canWrite ? setEditing : undefined}
          />
        )}
      </div>

      {/* Edit / create form */}
      {editing !== null && (
        <IssueForm
          schema={effectiveSchema}
          initial={editingContent}
          isNew={editing === 'new'}
          canDelete={canWrite && editing !== 'new'}
          issueKey={editingKey}
          creatorId={editing !== 'new' ? editing.creatorId : undefined}
          lastChangedById={editing !== 'new' && editing.sender !== editing.creatorId ? editing.sender : undefined}
          reactions={reactionsByIssue.get(editingKey ?? '') ?? new Map()}
          comments={editingComments}
          currentUserId={userId}
          onSave={async (content) => {
            const key = editingKey ?? newIssueKey();
            await doSave(key, content, editing !== 'new' && editing !== null ? editing : undefined);
          }}
          onDelete={editingKey ? () => doDelete(editingKey) : undefined}
          onCancel={() => setEditing(null)}
          onReact={(emoji) => { if (editingKey) doReact(editingKey, emoji); }}
          onComment={async (text) => { if (editingKey) await doComment(editingKey, text); }}
        />
      )}
      {editingSchema && (
        <SchemaEditor
          initial={effectiveSchema}
          onSave={doSaveSchema}
          onCancel={() => setEditingSchema(false)}
        />
      )}
    </div>
  );
}
