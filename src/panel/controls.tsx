/**
 * Thin row helpers built directly on official DSH primitives (`Button`, `Switch`, `Tag`)
 * and official compiled field layout classes (`official-styles.ts`).
 */
import type { ReactNode } from 'react'
import {
  Button, IconCheckOutlineRegular, IconCopyOutlineRegular, IconRefreshOutlineRegular, Switch, Tag, useClipboardCopy,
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
  checked,
  disabled,
  onChange,
}: {
  label: string
  description?: ReactNode
  badge?: ReactNode
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <div className={field.field}>
      <div className={field.head}>
        <span className={field.labelGroup}>
          <span className={field.label}>{label}</span>
          {badge !== undefined && <Tag tone="neutral" className="aaBridgeStatusTag">{badge}</Tag>}
        </span>
        <Switch label={label} checked={checked} disabled={Boolean(disabled)} onChange={onChange} />
      </div>
      {description !== undefined && <p className={field.hint}>{description}</p>}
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
    <div className={field.field}>
      <div className={field.head}>
        <span className={field.labelGroup}>
          <span className={field.label}>{label}</span>
          {badge !== undefined && <Tag tone="neutral" className="aaBridgeStatusTag">{badge}</Tag>}
        </span>
        {children !== undefined && <div className="aaBridgeActions">{children}</div>}
      </div>
      {description !== undefined && <p className={field.hint}>{description}</p>}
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
