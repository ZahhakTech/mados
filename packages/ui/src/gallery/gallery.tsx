// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Bell, CalendarCheck, Inbox, MessagesSquare, Plus, Search, Settings, Users, Wallet } from 'lucide-react';
import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { AiComposer, ModelPicker } from '../components/ai.tsx';
import { cn } from '../cn.ts';
import { Avatar, Badge, BrandMark, Icon, Input, Kbd, Label, Mono, Separator } from '../components/basics.tsx';
import { Button } from '../components/button.tsx';
import { Combobox } from '../components/combobox.tsx';
import { MonthPicker } from '../components/month-picker.tsx';
import { FileDrop, Stat } from '../components/figures.tsx';
import { Stepper, Tabs, TabsContent, TabsList, TabsTrigger } from '../components/navigation.tsx';
import { Checkbox, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '../components/controls.tsx';
import { BulkBar, Card, FieldRow, Notice, Skeleton, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tag, tagColours, Textarea, Toast } from '../components/data.tsx';
import { ChoiceCards, EditorGroup, EditorPage } from '../components/editor.tsx';
import { ScopeDialog } from '../components/scope-dialog.tsx';
import { EmptyState, NavGroup, NavItem, PageHeader } from '../components/layout.tsx';
import {
  Dialog,
  DialogContent,
  DialogTrigger,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetContent,
  SheetTrigger,
  Tooltip,
  TooltipProvider,
} from '../components/overlays.tsx';
import { brandStyleSheet, checkBrandColours, type BrandColours } from '../theme/brand.ts';
import { colourNames, defaultDensity, typeStyleNames } from '../tokens.generated.ts';
import { sampleBrands } from './sample-brands.ts';

const SCOPE = 'gallery-brand';
const GALLERY_LOGO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 16'%3E%3Crect y='1' width='14' height='14' rx='3'/%3E%3Crect x='18' y='5' width='40' height='6' rx='2'/%3E%3C/svg%3E";
const GALLERY_PHOTO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 4 4'%3E%3Crect width='4' height='4' opacity='.2'/%3E%3Ccircle cx='2' cy='1.6' r='.9'/%3E%3Cpath d='M.4 4a1.6 1.6 0 0 1 3.2 0z'/%3E%3C/svg%3E";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-b border-border py-5">
      <h2 className="text-heading text-text">{title}</h2>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <span className="w-24 shrink-0 text-small text-text-muted">{label}</span>
      {children}
    </div>
  );
}

const PEOPLE = [
  { id: 'sam', label: 'Sam Rivera', hint: 'sam@acme.example', lead: <Avatar name="Sam Rivera" size={22} /> },
  { id: 'kim', label: 'Kim Osei', hint: 'kim@acme.example', lead: <Avatar name="Kim Osei" size={22} /> },
  { id: 'lee', label: 'Lee Park', hint: 'lee@acme.example', lead: <Avatar name="Lee Park" size={22} /> },
];

function Components() {
  const [checked, setChecked] = useState(true);
  const [on, setOn] = useState(true);
  const [person, setPerson] = useState<string | null>('kim');
  const [files, setFiles] = useState<string[]>([]);
  const [section, setSection] = useState('basics');
  const [kind, setKind] = useState<string | null>('round-robin');
  const [scope, setScope] = useState<'primary' | 'danger' | null>(null);
  return (
    <>
      <Section title="Buttons">
        {(['primary', 'secondary', 'ghost', 'danger'] as const).map((variant) => (
          <Row key={variant} label={variant}>
            <Button variant={variant} size="lg">
              Save changes
            </Button>
            <Button variant={variant}>Save changes</Button>
            <Button variant={variant} size="sm">
              <Icon icon={Plus} size="sm" />
              New
            </Button>
            <Button variant={variant} size="icon" aria-label="Search">
              <Icon icon={Search} />
            </Button>
            <Button variant={variant} disabled>
              Disabled
            </Button>
          </Row>
        ))}
        <Row label="with key">
          <Button variant="primary">
            Send <Kbd className="border-kbd-on-accent-border bg-transparent text-accent-text">⌘↵</Kbd>
          </Button>
        </Row>
      </Section>

      <Section title="Inputs">
        <Row label="text">
          <div className="flex w-64 flex-col gap-1.5">
            <Label htmlFor="g-name">Name</Label>
            <Input id="g-name" defaultValue="Ada Lovelace" />
          </div>
          <Input className="w-64" placeholder="Search contacts" />
        </Row>
        <Row label="states">
          <Input className="w-48" aria-invalid defaultValue="not-an-email" />
          <Input className="w-48" disabled defaultValue="Disabled" />
          <Input className="w-48" readOnly defaultValue="Read only" />
        </Row>
        <Row label="select">
          <Select defaultValue="acme">
            <SelectTrigger className="w-48" aria-label="Sub-account">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="acme">Acme</SelectItem>
              <SelectItem value="birch">Birch</SelectItem>
              <SelectItem value="cedar" disabled>
                Cedar
              </SelectItem>
            </SelectContent>
          </Select>
        </Row>
        <Row label="switch">
          <Switch checked={on} onCheckedChange={setOn} aria-label="On" />
          <Switch checked={false} aria-label="Off" />
          <Switch disabled aria-label="Disabled" />
        </Row>
        <Row label="checkbox">
          <Checkbox checked={checked} onCheckedChange={(v) => setChecked(v === true)} aria-label="Checked" />
          <Checkbox aria-label="Unchecked" />
          <Checkbox checked="indeterminate" aria-label="Part-checked" />
          <Checkbox disabled aria-label="Disabled" />
        </Row>
      </Section>

      <Section title="Badges, numbers and keys">
        <Row label="badges">
          <Badge>12</Badge>
          <Badge tone="accent">AI</Badge>
          <Badge tone="danger">3</Badge>
          <Badge tone="warning">Due</Badge>
          <Badge tone="success">Paid</Badge>
        </Row>
        <Row label="narrow">
          <span className="flex w-20 items-center gap-1">
            <span className="min-w-0 truncate text-body">Your name</span>
            <Badge>Short answer</Badge>
          </span>
          <span className="flex w-16">
            <Badge>Short answer</Badge>
          </span>
        </Row>
        <Row label="mono">
          <Mono>+44 20 7946 0958</Mono>
          <Mono className="text-mono-money">$1,204.50</Mono>
        </Row>
        <Row label="figure">
          <span className="text-figure text-text tabular-nums">48,210</span>
          <span className="text-figure text-text tabular-nums">$1,204.50</span>
        </Row>
        <Row label="keys">
          <Kbd>⌘K</Kbd>
          <Kbd>⌘J</Kbd>
          <Kbd>Esc</Kbd>
        </Row>
      </Section>

      <Section title="Avatars and Brand marks">
        <Row label="slots">
          {['Ada Lovelace', 'Bob', 'Cy', 'Northwind', 'Fabrikam', 'Zygmunt'].map((name) => (
            <Avatar key={name} name={name} />
          ))}
        </Row>
        <Row label="sizes">
          {([18, 22, 28, 32, 44, 48] as const).map((size) => (
            <Avatar key={size} name="Ada Lovelace" size={size} />
          ))}
        </Row>
        <Row label="photo">
          <Avatar name="Ada Lovelace" size={44} src={GALLERY_PHOTO} />
          <Avatar name="Ada Lovelace" size={44} src="data:," />
        </Row>
        <Row label="mark">
          <BrandMark name="Harbor Digital" />
          <BrandMark name="Bay" />
        </Row>
        <Row label="logo">
          <BrandMark name="Harbor Digital" logoUrl={GALLERY_LOGO} />
        </Row>
      </Section>

      <Section title="Menu">
        <div data-menu className="dark w-sidebar rounded-lg border border-border bg-sidebar p-2 text-text">
          <NavGroup label="Today">
            <NavItem icon={Inbox} label="Conversations" count={4} href="#conversations" current />
            <NavItem icon={Users} label="Contacts" href="#contacts" />
            <NavItem icon={Settings} label="Settings" href="#settings" />
          </NavGroup>
        </div>
      </Section>

      <Section title="Page header and empty state">
        <div className="overflow-hidden rounded-lg border border-border bg-surface">
          <PageHeader
            title="Contacts"
            description="Everyone this Sub-account talks to."
            actions={
              <Button variant="primary" size="sm">
                <Icon icon={Plus} size="sm" />
                New contact
              </Button>
            }
          />
          <EmptyState icon={Users} title="No contacts yet" description="Add one, or import a spreadsheet." action={<Button size="sm">Import</Button>} />
        </div>
      </Section>

      <Section title="Lists and records">
        <Row label="table">
          <div className="w-full overflow-hidden rounded-md border border-border">
            <Table>
              <TableHeader>
                <tr>
                  <TableHead className="w-10">
                    <Checkbox aria-label="Select page" checked="indeterminate" />
                  </TableHead>
                  <TableHead sort="asc" onSort={() => undefined}>
                    Name
                  </TableHead>
                  <TableHead sort="none" onSort={() => undefined}>
                    Phone
                  </TableHead>
                  <TableHead>Tags</TableHead>
                </tr>
              </TableHeader>
              <TableBody>
                <TableRow selected>
                  <TableCell className="w-10">
                    <Checkbox aria-label="Select Ada" checked />
                  </TableCell>
                  <TableCell className="text-body-medium">Ada Lovelace</TableCell>
                  <TableCell>
                    <Mono>+12025550143</Mono>
                  </TableCell>
                  <TableCell>
                    <Tag>vip</Tag>
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="w-10">
                    <Checkbox aria-label="Select Bob" />
                  </TableCell>
                  <TableCell className="text-body-medium">Bob</TableCell>
                  <TableCell>
                    <Mono>+12025550199</Mono>
                  </TableCell>
                  <TableCell />
                </TableRow>
                <TableRow>
                  <TableCell className="w-10">
                    <Skeleton className="size-checkbox" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="w-32" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="w-24" />
                  </TableCell>
                  <TableCell>
                    <Skeleton className="w-12" />
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        </Row>
        <Row label="bulk bar">
          <BulkBar
            label="2 selected"
            actions={
              <>
                <Button variant="ghost" size="sm">
                  Add tag
                </Button>
                <Button variant="ghost" size="sm" className="text-danger">
                  Delete
                </Button>
              </>
            }
          />
        </Row>
        <Row label="tags">
          <Tag>vip</Tag>
          <Tag removeLabel="Remove webinar" onRemove={() => undefined}>
            webinar
          </Tag>
        </Row>
        <Row label="tag colours">
          {tagColours.map((colour) => (
            <Tag key={colour} colour={colour} removeLabel={`Remove ${colour}`} onRemove={() => undefined}>
              {colour}
            </Tag>
          ))}
        </Row>
        <Row label="card">
          <Card title="Contact details" className="w-96" actions={<Button size="sm" variant="ghost">Edit</Button>}>
            <div className="flex flex-col px-3 py-2">
              <FieldRow label="City">
                <span className="text-body text-text">Paris</span>
              </FieldRow>
              <FieldRow label="Email" htmlFor="g-email" error="ada@ is not a valid email address.">
                <Input id="g-email" aria-invalid defaultValue="ada@" />
              </FieldRow>
            </div>
          </Card>
          <Card title="Note" className="w-80">
            <div className="p-3">
              <Textarea placeholder="Write a note" />
              <Textarea className="mt-3" readOnly defaultValue="Called back on Monday; booked a check-up." />
            </div>
          </Card>
        </Row>
        <Row label="ai composer">
          <GalleryComposer />
        </Row>
        <Row label="notices">
          <div className="flex w-full max-w-140 flex-col gap-2">
            <Notice title="This smart list names a deleted field" description="It shows nothing until the condition is changed." tone="warning" />
            <Notice title="Contacts could not be loaded" description="The connection dropped." tone="danger" action={<Button size="sm">Try again</Button>} />
            <Notice title="Waiting for a person to approve" tone="info" />
            <Notice title="Saved" tone="success" />
          </div>
        </Row>
        <Row label="toast">
          <div className="relative h-14 w-full">
            <Toast className="absolute top-auto bottom-2" message="City saved" actionLabel="Undo" onAction={() => undefined} closeLabel="Close" onClose={() => undefined} />
          </div>
        </Row>
      </Section>

      <Section title="Tabs and steps">
        <Row label="tabs">
          <Tabs defaultValue="builder" className="w-full max-w-120">
            <TabsList aria-label="Workflow">
              <TabsTrigger value="builder">Builder</TabsTrigger>
              <TabsTrigger value="settings">Settings</TabsTrigger>
              <TabsTrigger value="history">Enrollment history</TabsTrigger>
              <TabsTrigger value="logs" disabled>
                Execution logs
              </TabsTrigger>
            </TabsList>
            <TabsContent value="builder" className="py-3 text-body text-text-secondary">
              The canvas goes here.
            </TabsContent>
            <TabsContent value="settings" className="py-3 text-body text-text-secondary">
              Sending window and re-entry.
            </TabsContent>
            <TabsContent value="history" className="py-3 text-body text-text-secondary">
              Who entered and when.
            </TabsContent>
          </Tabs>
        </Row>
        <Row label="stepper">
          <Stepper label="Import steps" steps={['Upload', 'Map fields', 'Review', 'Import']} current={2} />
        </Row>
      </Section>

      <Section title="Editor page and choice cards">
        <div className="w-full rounded-lg border border-border px-4" data-testid="gallery-editor">
          <EditorPage
            title="Dental check-up"
            titleExtra={<Badge>Off</Badge>}
            backLabel="Back to calendars"
            onBack={() => undefined}
            actions={<Button variant="primary">Save</Button>}
            navLabel="Calendar settings"
            unsavedLabel="Not saved yet"
            value={section}
            onValueChange={setSection}
            sections={[
              {
                id: 'basics',
                label: 'Basic details',
                icon: Settings,
                content: (
                  <>
                    <EditorGroup title="Name and length">
                      <FieldRow label="Calendar name" htmlFor="gallery-editor-name">
                        <Input id="gallery-editor-name" defaultValue="Dental check-up" />
                      </FieldRow>
                      <FieldRow label="Meeting length (minutes)" htmlFor="gallery-editor-length">
                        <Input id="gallery-editor-length" type="number" defaultValue={30} />
                      </FieldRow>
                    </EditorGroup>
                    <EditorGroup title="Booking page" description="Visitors book on this page while it is published." aside={<Switch checked={on} onCheckedChange={setOn} aria-label="Published" />}>
                      <Mono>/book/dental-check-up</Mono>
                    </EditorGroup>
                  </>
                ),
              },
              { id: 'team', label: 'Team', icon: Users, unsaved: true, content: <EditorGroup title="Who is booked">Round robin across Sam and Kim.</EditorGroup> },
              { id: 'notifications', label: 'Notifications', icon: Bell, content: <EditorGroup title="Reminders">One day before, by email.</EditorGroup> },
            ]}
          />
        </div>
        <Row label="choice cards">
          <ChoiceCards
            className="w-full"
            label="Kind of calendar"
            value={kind}
            onValueChange={setKind}
            options={[
              { value: 'one', icon: Users, title: 'Personal', description: 'One person takes every booking.', example: 'A consultant’s intro call' },
              { value: 'round-robin', icon: Users, title: 'Round robin', description: 'Bookings are shared across a team.', example: 'Sales demos' },
              { value: 'class', icon: CalendarCheck, title: 'Class', description: 'Many people book the same time.', example: 'A spin class of 12' },
            ]}
          />
        </Row>
        <Row label="choice cards, one not offered yet">
          <ChoiceCards
            className="w-full"
            label="Kind of chat"
            value={kind}
            onValueChange={setKind}
            options={[
              { value: 'one', icon: Users, title: 'Live chat', description: 'Talk with visitors as they browse.' },
              { value: 'round-robin', icon: CalendarCheck, title: 'WhatsApp chat', description: 'Sends visitors to WhatsApp.', disabled: true, aside: <a href="#channels" className="text-text-accent hover:underline">Connect a WhatsApp number</a> },
            ]}
          />
        </Row>
      </Section>

      <Section title="Pickers">
        <Row label="combobox">
          <div className="w-64">
            <Combobox
              options={PEOPLE}
              value={person}
              onValueChange={setPerson}
              text={{ label: 'Assigned to', placeholder: 'Pick a person', search: 'Search people', empty: 'No one found', clear: 'Unassign' }}
            />
          </div>
          <div className="w-64">
            <Combobox options={PEOPLE} value={null} onValueChange={() => undefined} text={{ label: 'Owner', placeholder: 'Pick a person', search: 'Search people', empty: 'No one found' }} />
          </div>
          <div className="w-48">
            <Combobox options={PEOPLE} value="sam" disabled onValueChange={() => undefined} text={{ label: 'Owner', placeholder: 'Pick a person', search: 'Search', empty: 'No one found' }} />
          </div>
        </Row>
        <Row label="month">
          <GalleryMonth />
          <div className="w-72">
            <MonthPicker month="2026-12" onMonthChange={() => undefined} value={null} onSelect={() => undefined} locale="en-US" loading labels={{ previous: 'Earlier month', next: 'Later month' }} />
          </div>
        </Row>
      </Section>

      <Section title="Figures and files">
        <Row label="stat">
          <div className="grid w-full max-w-180 grid-cols-2 gap-3">
            <Stat label="Unread conversations" value="5" icon={MessagesSquare} change={{ text: '+2', direction: 'up', tone: 'neutral' }} hint="since yesterday" />
            <Stat label="Pipeline value" value="$41,800.00" change={{ text: '+12%', direction: 'up', tone: 'good' }} hint="this month" />
            <Stat label="Wallet" value="$500.00" icon={Wallet} change={{ text: '−8%', direction: 'down', tone: 'bad' }} />
            <Stat label="Appointments today" value="" icon={CalendarCheck} loading />
          </div>
        </Row>
        <Row label="file drop">
          <FileDrop className="w-full max-w-120" accept=".csv,text/csv" onFiles={(f) => setFiles(f.map((x) => x.name))} text={{ choose: 'Choose a CSV file or drop it here', hint: 'Up to 50 MB' }}>
            {files.length > 0 ? <span className="text-small text-text-muted">{files.join(', ')}</span> : null}
          </FileDrop>
          <FileDrop className="w-64" disabled onFiles={() => undefined} text={{ choose: 'Upload images' }} />
        </Row>
      </Section>

      <Section title="Overlays">
        <Row label="open">
          <Dialog>
            <DialogTrigger asChild>
              <Button>Dialog</Button>
            </DialogTrigger>
            <DialogContent title="Rename view" description="Views are shared with your team." closeLabel="Close">
              <Input defaultValue="Hot leads" />
              <div className="flex justify-end gap-2">
                <Button>Cancel</Button>
                <Button variant="primary">Save</Button>
              </div>
            </DialogContent>
          </Dialog>
          <Sheet>
            <SheetTrigger asChild>
              <Button>
                <Icon icon={Bell} size="sm" />
                Sheet
              </Button>
            </SheetTrigger>
            <SheetContent title="Notifications" closeLabel="Close">
              <EmptyState icon={Bell} title="You're all caught up" />
            </SheetContent>
          </Sheet>
          <Popover>
            <PopoverTrigger asChild>
              <Button>Popover</Button>
            </PopoverTrigger>
            <PopoverContent>
              <p className="text-body text-text">Popovers hold small forms and details.</p>
            </PopoverContent>
          </Popover>
          <Menu>
            <MenuTrigger asChild>
              <Button>Menu</Button>
            </MenuTrigger>
            <MenuContent>
              <MenuLabel>View</MenuLabel>
              <MenuItem>Rename</MenuItem>
              <MenuItem>Duplicate</MenuItem>
              <MenuSeparator />
              <MenuItem className="text-danger">Delete</MenuItem>
            </MenuContent>
          </Menu>
          <Tooltip label="Search" shortcut="⌘K">
            <Button size="icon" aria-label="Search">
              <Icon icon={Search} />
            </Button>
          </Tooltip>
        </Row>
        <Row label="scope">
          <Button onClick={() => setScope('primary')}>Scope dialog</Button>
          <Button variant="danger" onClick={() => setScope('danger')}>
            Scope dialog, danger
          </Button>
          <ScopeDialog
            open={scope !== null}
            title={scope === 'danger' ? 'Cancel a repeating appointment' : 'Change a repeating appointment'}
            description="Appointment 3 of 10 in this series."
            label="Which appointments"
            options={
              scope === 'danger'
                ? [
                    { value: 'this', label: 'This appointment' },
                    { value: 'all', label: 'All in the series' },
                  ]
                : [
                    { value: 'this', label: 'This appointment' },
                    { value: 'following', label: 'This and following', description: 'This one and every later one.' },
                    { value: 'all', label: 'All in the series' },
                  ]
            }
            confirmLabel={scope === 'danger' ? 'Cancel appointments' : 'Save'}
            cancelLabel="Keep"
            closeLabel="Close"
            tone={scope ?? 'primary'}
            onConfirm={() => setScope(null)}
            onCancel={() => setScope(null)}
          />
        </Row>
      </Section>

      <Section title="Type styles">
        <div className="grid grid-cols-2 gap-x-6 gap-y-2">
          {typeStyleNames.map((name) => (
            <TypeSample key={name} name={name} />
          ))}
        </div>
      </Section>

      <Section title="Colours">
        <div className="grid grid-cols-3 gap-2">
          {colourNames.map((name) => (
            <div key={name} className="flex items-center gap-2">
              <span className="size-6 shrink-0 rounded-sm border border-border bg-(--swatch)" style={{ '--swatch': `var(--${name})` } as CSSProperties} />
              <span className="truncate font-mono text-mono-small text-text-muted">{name}</span>
            </div>
          ))}
        </div>
      </Section>
    </>
  );
}

function TypeSample({ name }: { name: string }) {
  const classes: Record<string, string> = {
    'title-xl': 'text-title-xl',
    'title-lg': 'text-title-lg',
    'title-md': 'text-title-md',
    'title-sm': 'text-title-sm',
    'product-name': 'text-product-name',
    heading: 'text-heading',
    body: 'text-body',
    'body-medium': 'text-body-medium',
    message: 'text-message',
    control: 'text-control',
    'control-sm': 'text-control-sm',
    small: 'text-small',
    'small-medium': 'text-small-medium',
    caption: 'text-caption',
    'caption-medium': 'text-caption-medium',
    figure: 'text-figure tabular-nums',
    'mono-day': 'font-mono text-mono-day',
    'mono-money': 'font-mono text-mono-money',
    mono: 'font-mono text-mono',
    'mono-meta': 'font-mono text-mono-meta',
    'mono-small': 'font-mono text-mono-small',
    'mono-kbd': 'font-mono text-mono-kbd',
    'mono-badge': 'font-mono text-mono-badge',
    'mono-tag': 'font-mono text-mono-tag',
  };
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className={cn('truncate text-text', classes[name])}>{name.startsWith('mono') ? '12:45 · $1,204.50' : name === 'figure' ? '48,210' : 'Quiet pro'}</span>
      <span className="shrink-0 font-mono text-mono-small text-text-muted">{name}</span>
    </div>
  );
}

function Panel({ theme }: { theme: 'light' | 'dark' }) {
  return (
    <div className={cn(theme, 'min-w-0 flex-1 rounded-lg border border-border bg-bg px-5 text-text')}>
      <p className="pt-4 font-mono text-mono-small text-text-muted">{theme}</p>
      <Components />
    </div>
  );
}

export function Gallery() {
  const [density, setDensity] = useState<'compact' | 'comfortable'>(defaultDensity);
  const [dir, setDir] = useState<'ltr' | 'rtl'>('ltr');
  const [brandKey, setBrandKey] = useState('default');
  const brand: BrandColours = sampleBrands[brandKey] ?? {};
  const brandCss = useMemo(() => (checkBrandColours(brand).length ? '' : brandStyleSheet(brand, `.${SCOPE}`)), [brand]);
  const problems = checkBrandColours(brand);

  return (
    <TooltipProvider delayDuration={300}>
      <div className={cn(SCOPE, 'min-h-dvh bg-bg text-text')} data-density={density} dir={dir}>
        {brandCss ? <style>{brandCss}</style> : null}
        <header className="flex flex-wrap items-center gap-4 border-b border-border bg-surface px-6 py-3">
          <h1 className="text-title-sm">Component gallery</h1>
          <Separator orientation="vertical" className="h-5" />
          <Choice label="Density" value={density} options={['compact', 'comfortable']} onChange={(v) => setDensity(v as typeof density)} />
          <Choice label="Direction" value={dir} options={['ltr', 'rtl']} onChange={(v) => setDir(v as typeof dir)} />
          <Choice label="Brand" value={brandKey} options={Object.keys(sampleBrands)} onChange={setBrandKey} />
          {problems.length ? (
            <Badge tone="danger">
              {problems.length} contrast {problems.length === 1 ? 'rule fails' : 'rules fail'}: not applied
            </Badge>
          ) : null}
        </header>
        <div className="flex flex-col gap-4 p-6 lg:flex-row">
          <Panel theme="light" />
          <Panel theme="dark" />
        </div>
      </div>
    </TooltipProvider>
  );
}

function GalleryMonth() {
  const [month, setMonth] = useState('2026-11');
  const [value, setValue] = useState<string | null>('2026-11-24');
  const marked = useMemo(() => {
    const open = new Set<string>();
    for (let d = 20; d <= 30; d++) {
      const date = `2026-11-${String(d).padStart(2, '0')}`;
      const day = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (day !== 0 && day !== 6) open.add(date);
    }
    return open;
  }, []);
  return (
    <div className="w-72">
      <MonthPicker
        month={month}
        onMonthChange={setMonth}
        value={value}
        onSelect={setValue}
        locale="en-GB"
        today="2026-11-19"
        min="2026-11-19"
        marked={marked}
        isDisabled={(date) => {
          const day = new Date(`${date}T00:00:00Z`).getUTCDay();
          return day === 0 || day === 6;
        }}
        labels={{ previous: 'Earlier month', next: 'Later month', marked: 'open times' }}
      />
    </div>
  );
}

function Choice({ label, value, options, onChange }: { label: string; value: string; options: string[]; onChange: (v: string) => void }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-small text-text-muted">{label}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="w-36" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o} value={o}>
              {o}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

const COMPOSER_TEXT = {
  placeholder: 'Ask anything',
  send: 'Send',
  stop: 'Stop',
  removeChip: (label: string) => `Remove ${label}`,
  micStart: 'Speak',
  micStop: 'Stop listening',
  micCancel: 'Cancel',
  nothingHeard: 'Nothing was heard. Try again closer to the microphone.',
  micWorking: 'Writing what you said',
  listening: 'Listening',
  micBlocked: 'The microphone is blocked. Type instead.',
  micUnavailable: 'No microphone found. Type instead.',
};
const MODELS = [
  { key: 'everyday', name: 'Everyday', description: 'Quick, for most questions and changes' },
  { key: 'larger', name: 'Larger', description: 'Thinks longer for big jobs. About 13 times the cost.' },
];

function GalleryComposer() {
  const [value, setValue] = useState('Make it calmer, with one question at a time');
  const [model, setModel] = useState('everyday');
  const [chips, setChips] = useState([{ key: 'form', label: 'Bayside Dental Contact Form' }]);
  return (
    <div className="flex w-90 flex-col gap-3">
      <AiComposer
        value={value}
        onValueChange={setValue}
        onSubmit={() => setValue('')}
        text={COMPOSER_TEXT}
        chips={chips}
        onRemoveChip={(key) => setChips((all) => all.filter((c) => c.key !== key))}
        transcribe={() => Promise.resolve('Make it calmer')}
        tools={<ModelPicker options={MODELS} value={model} onValueChange={setModel} label="Model" />}
      />
      <AiComposer value="" onValueChange={() => undefined} onSubmit={() => undefined} text={COMPOSER_TEXT} busy onStop={() => undefined} transcribe={() => Promise.resolve('Make it calmer')} />
    </div>
  );
}
