/**
 * Thin row helpers built directly on official DSH primitives (`Button`, `Switch`, `Tag`)
 * and official compiled field layout classes (`official-styles.ts`).
 */
import { useId, type ReactNode } from 'react'
import {
  Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconCopyOutlineRegular,
  IconRefreshOutlineRegular, Switch, Tag, useClipboardCopy, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { field } from './official-styles.js'

export function ExternalLink({ href, className, children }: {
  href: string
  className?: string
  children: ReactNode
}) {
  return <a href={href} className={className} target="_blank" rel="noreferrer">{children}</a>
}

export function ToggleRow({
  label,
  description,
  badge,
  badgeTone = 'neutral',
  checked,
  disabled,
  onChange,
}: {
  label: string
  description?: ReactNode
  badge?: ReactNode
  badgeTone?: TagTone
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <div className="aaBridgeControlRow">
      <div className="aaBridgeControlCopy">
        <span className="aaBridgeControlTitleRow">
          <span className="aaBridgeRowTitle">{label}</span>
          {badge !== undefined && <Tag tone={badgeTone} className="aaBridgeStatusTag">{badge}</Tag>}
        </span>
        {description !== undefined && <p className={field.hint}>{description}</p>}
      </div>
      <div className="aaBridgeControlEnd">
        <Switch label={label} checked={checked} disabled={Boolean(disabled)} onChange={onChange} />
      </div>
    </div>
  )
}

export function ControlRow({
  label,
  description,
  badge,
  children,
}: {
  label: ReactNode
  description?: ReactNode
  badge?: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="aaBridgeControlRow">
      <div className="aaBridgeControlCopy">
        <span className="aaBridgeControlTitleRow">
          <span className="aaBridgeRowTitle">{label}</span>
          {badge !== undefined && <Tag tone="neutral" className="aaBridgeStatusTag">{badge}</Tag>}
        </span>
        {description !== undefined && <p className={field.hint}>{description}</p>}
      </div>
      {children !== undefined && <div className="aaBridgeActions aaBridgeControlEnd">{children}</div>}
    </div>
  )
}

export function SettingsGroup({
  title,
  badge,
  action,
  dimmed,
  flush,
  bare,
  footer,
  children,
}: {
  title?: ReactNode
  badge?: ReactNode
  action?: ReactNode
  dimmed?: boolean | undefined
  flush?: boolean | undefined
  bare?: boolean | undefined
  footer?: ReactNode
  children: ReactNode
}) {
  const headingId = useId()
  const hasHeader = title !== undefined || badge !== undefined || action !== undefined
  return (
    <section
      className={dimmed ? 'aaBridgeGroup aaBridgeDimmed' : 'aaBridgeGroup'}
      aria-labelledby={title !== undefined ? headingId : undefined}
    >
      {hasHeader && (
        <div className="aaBridgeGroupHead">
          <div className="aaBridgeGroupHeadLeft">
            {title !== undefined && <h3 id={headingId} className="aaBridgeGroupTitle">{title}</h3>}
            {badge !== undefined && <Tag tone="neutral" className="aaBridgeStatusTag">{badge}</Tag>}
          </div>
          {action !== undefined && <div className="aaBridgeGroupHeadActions">{action}</div>}
        </div>
      )}
      {bare ? children : (
        <div className={flush ? 'aaBridgeGroupCard aaBridgeGroupCardFlush' : 'aaBridgeGroupCard'}>
          {children}
        </div>
      )}
      {footer !== undefined && footer !== null && footer !== false && (
        <div className="aaBridgeGroupFeedback">{footer}</div>
      )}
    </section>
  )
}

function ExpandableHeader({
  regionId,
  headerClassName,
  label,
  badge,
  description,
  summary,
  actions,
  open,
  onToggle,
  expandLabel,
  collapseLabel,
}: {
  regionId: string
  headerClassName: string
  label: ReactNode
  badge?: ReactNode
  description?: ReactNode
  summary?: ReactNode
  actions?: ReactNode
  open: boolean
  onToggle: () => void
  expandLabel: string
  collapseLabel: string
}) {
  return (
    <div className={headerClassName}>
      <button
        type="button"
        className="aaBridgeExpandTrigger"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={onToggle}
      >
        <span className="aaBridgeExpandTitleRow">
          <span className="aaBridgeRowTitle">{label}</span>
          {badge !== undefined && <Tag tone="neutral" className="aaBridgeStatusTag">{badge}</Tag>}
        </span>
        {description !== undefined && <span className={field.hint}>{description}</span>}
      </button>
      <div className="aaBridgeExpandRight">
        {!open && summary !== undefined && <span className="aaBridgeExpandSummary">{summary}</span>}
        {actions !== undefined && <div className="aaBridgeActions">{actions}</div>}
        <button
          type="button"
          className="aaBridgeExpanderBtn"
          aria-label={open ? collapseLabel : expandLabel}
          title={open ? collapseLabel : expandLabel}
          aria-expanded={open}
          aria-controls={regionId}
          onClick={onToggle}
        >
          <IconChevronDownOutlineRegular size={12} />
        </button>
      </div>
    </div>
  )
}

export function ExpandableRow({
  label,
  badge,
  description,
  summary,
  actions,
  open,
  onToggle,
  expandLabel,
  collapseLabel,
  children,
}: {
  label: ReactNode
  badge?: ReactNode
  description?: ReactNode
  summary?: ReactNode
  actions?: ReactNode
  open: boolean
  onToggle: () => void
  expandLabel: string
  collapseLabel: string
  children: ReactNode
}) {
  const regionId = useId()
  return (
    <div className="aaBridgeExpandRow" data-open={open ? '' : undefined}>
      <ExpandableHeader
        regionId={regionId}
        headerClassName="aaBridgeExpandHead"
        label={label}
        badge={badge}
        description={description}
        summary={summary}
        actions={actions}
        open={open}
        onToggle={onToggle}
        expandLabel={expandLabel}
        collapseLabel={collapseLabel}
      />
      {open && (
        <div id={regionId} className="aaBridgeExpandBody">
          {children}
        </div>
      )}
    </div>
  )
}

export function ExpandableCard({
  id,
  label,
  badge,
  description,
  summary,
  actions,
  open,
  onToggle,
  expandLabel,
  collapseLabel,
  children,
}: {
  id?: string | undefined
  label: ReactNode
  badge?: ReactNode
  description?: ReactNode
  summary?: ReactNode
  actions?: ReactNode
  open: boolean
  onToggle: () => void
  expandLabel: string
  collapseLabel: string
  children: ReactNode
}) {
  const regionId = useId()
  return (
    <div id={id} className="aaBridgeExpandCard" data-open={open ? '' : undefined}>
      <ExpandableHeader
        regionId={regionId}
        headerClassName="aaBridgeExpandCardHeader"
        label={label}
        badge={badge}
        description={description}
        summary={summary}
        actions={actions}
        open={open}
        onToggle={onToggle}
        expandLabel={expandLabel}
        collapseLabel={collapseLabel}
      />
      {open && (
        <div id={regionId} className="aaBridgeExpandCardBody">
          {children}
        </div>
      )}
    </div>
  )
}

export function FactRow({
  label,
  value,
  stacked,
  children,
}: {
  label: ReactNode
  value?: ReactNode
  stacked?: boolean | undefined
  children?: ReactNode
}) {
  return (
    <div className="aaBridgeFactRow" data-stacked={stacked ? '' : undefined}>
      <span className="aaBridgeFactLabel">{label}</span>
      {children !== undefined ? children : <code className="aaBridgeFactValue">{value}</code>}
    </div>
  )
}

export function RefreshIconButton({
  label,
  spinning,
  disabled,
  onClick,
}: {
  label: string
  spinning?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="aaBridgeIconBtn"
      icon={<IconRefreshOutlineRegular size={16} />}
      aria-label={label}
      title={label}
      data-spinning={spinning ? '' : undefined}
      disabled={disabled}
      onClick={onClick}
    />
  )
}

export function CopyActionButton({
  text,
  label,
  copiedLabel,
  disabled,
}: {
  text: string
  label: string
  copiedLabel: string
  disabled?: boolean
}) {
  const { copied, onCopy } = useClipboardCopy(text)
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={Boolean(disabled)}
      icon={copied ? <IconCheckOutlineRegular size={13} /> : <IconCopyOutlineRegular size={13} />}
      onClick={onCopy}
    >
      {copied ? copiedLabel : label}
    </Button>
  )
}
