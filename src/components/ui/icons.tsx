/** Doop's UI icon set: Lucide (ISC), drawn on a 24 grid with round caps and
 *  joins at a 1.6 stroke: the weight of the Abyss mockups, where a glyph
 *  reads as clearly as the 13px label beside it. A glyph the mockups draw
 *  (the rail, the editor bar, the composer) goes through `drawn` with their
 *  own paths; the rest come from Lucide through `icon`.
 *
 *  Every icon is re-exported under the name the app already uses, wrapped to
 *  default to 16px, the size inside a button. `size` picks a named step from
 *  ICON_SIZE (`size="rail"` for the 14px rail rows, menus and the editor
 *  chrome) or takes a pixel count, and holds inside a Button or a tab, whose
 *  own svg rule would otherwise make it 16px. Without `size`, width/height
 *  or a `size-*` class override the default; a caller's own `strokeWidth`
 *  always wins. */

import type { ComponentType, ReactNode, SVGProps } from 'react'
import {
  Bold,
  Italic,
  Underline,
  Strikethrough,
  List,
  ListOrdered,
  Activity,
  AlignStartVertical,
  AlignCenterVertical,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignCenterHorizontal,
  AlignEndHorizontal,
  FlipHorizontal2,
  FlipVertical2,
  Droplet,
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  AppWindow,
  Bell,
  Blocks,
  Component as LucideComponent,
  Calendar,
  BookOpen,
  Brain,
  Building2,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Columns3,
  Rows3,
  Crosshair,
  ChevronsDownUp,
  CircleDot,
  CircleHelp,
  CirclePlus,
  Clipboard,
  CodeXml,
  Hourglass,
  Timer,
  CreditCard,
  Plug,
  Eye,
  EyeOff,
  Folder,
  FolderPlus,
  File,
  FileText,
  LayoutTemplate,
  Lock,
  LockOpen,
  Menu,
  Minus,
  Monitor,
  Moon,
  PanelLeft,
  PanelsLeftRight,
  PictureInPicture2,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  Pencil,
  PencilRuler,
  PenTool,
  Pause,
  SkipBack,
  Clapperboard,
  Plus,
  Puzzle,
  RadioTower,
  Route,
  Scissors,
  Settings,
  Share2,
  SlidersHorizontal,
  AlignHorizontalSpaceAround,
  AlignVerticalSpaceAround,
  GapHorizontal,
  GapVertical,
  SquareDashed,
  Shield,
  Trash2,
  Unlink,
  Unplug,
  User,
  Workflow,
  Server,
  Flag,
  MousePointerClick,
  SquareMousePointer,
  X,
  Braces,
  Blend,
  Palette,
  Ruler,
  Space,
  ZoomIn,
  StepBack,
  StepForward,
  Keyboard,
  Info,
  FilePlus2,
  Images,
  DoorOpen,
  ImagePlus,
  LoaderCircle,
  Package,
  Proportions,
  Save,
} from 'lucide-react'

import { cn } from '@/lib/utils'

type SvgProps = Omit<SVGProps<SVGSVGElement>, 'ref'>

/** The stroke every chrome glyph is drawn at, in the icon's 24-unit grid. */
export const ICON_STROKE = 1.6

/** The sizes a glyph is drawn at, by where it sits: 14px beside a rail row's,
 *  a menu item's or a tab's 12.5px label (a hair under its cap height), 16px
 *  inside a button. One table, so a page cannot mix them by accident. */
export const ICON_SIZE = { rail: 14, button: 16 } as const

export type IconSize = keyof typeof ICON_SIZE | number

export type IconProps = SvgProps & { size?: IconSize }

function px(size: IconSize = 'button') {
  return typeof size === 'number' ? size : ICON_SIZE[size]
}

/* An asked-for size goes inline as well as into the attributes: Button and
   TabsTrigger size any descendant svg without a `size-*` class to 16px, and
   a stylesheet rule beats an attribute but not an inline style. Unasked, the
   attributes alone keep the 16px default overridable by those parents. */
function sized({ size, style, ...props }: IconProps): SvgProps {
  const side = px(size)
  return {
    width: side,
    height: side,
    style: size === undefined ? style : { width: side, height: side, ...style },
    ...props,
  }
}

function icon(Base: ComponentType<SvgProps>) {
  return function Icon(props: IconProps) {
    return <Base strokeWidth={ICON_STROKE} aria-hidden {...sized(props)} />
  }
}

/** A glyph as the Abyss mockups draw it, on the same grid, caps and stroke.
 *  The rail's hover motion (styles.css) finds it by `drawn-<name>`. */
function drawn(name: string, paths: ReactNode) {
  return function Icon({ className, ...props }: IconProps) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={ICON_STROKE}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        className={cn('drawn', `drawn-${name}`, className)}
        {...sized(props)}
      >
        {paths}
      </svg>
    )
  }
}

export const BoldIcon = icon(Bold)
export const ItalicIcon = icon(Italic)
export const UnderlineIcon = icon(Underline)
export const StrikethroughIcon = icon(Strikethrough)
export const BulletListIcon = icon(List)
export const OrderedListIcon = icon(ListOrdered)

export const XIcon = icon(X)
export const HorizontalPaddingIcon = icon(AlignHorizontalSpaceAround)
export const VerticalPaddingIcon = icon(AlignVerticalSpaceAround)
/** the space between columns (`column-gap`) */
export const ColumnGapIcon = icon(GapHorizontal)
/** the space between rows (`row-gap`) */
export const RowGapIcon = icon(GapVertical)
/** Flex wrap: a line running out and turning down onto the next one. Lucide's
 *  wrap-text ends in an arrowhead; this one stops at the turn (Abyss rule 4). */
export function WrapTextIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={ICON_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...sized(props)}
    >
      <path d="M3 6h18" />
      <path d="M3 12h15a3 3 0 0 1 0 6h-4" />
      <path d="M3 18h6" />
    </svg>
  )
}
export const SquareDashedIcon = icon(SquareDashed)
export const MoreHorizontalIcon = drawn(
  'more',
  <>
    <circle cx="5.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="18.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
  </>,
)
export const PlugIcon = icon(Plug)
export const ShareIcon = icon(Share2)
export const CopyIcon = drawn(
  'copy',
  <>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
    <path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
  </>,
)
export const ClipboardIcon = icon(Clipboard)
/** Cut. */
export const ScissorsIcon = icon(Scissors)
export const TrashIcon = icon(Trash2)
export const CheckIcon = icon(Check)
/** something failed: the ring and its mark */
export const AlertIcon = drawn(
  'alert',
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 8v5M12 16.3v.2" />
  </>,
)
export const ChevronRightIcon = icon(ChevronRight)
export const ChevronDownIcon = icon(ChevronDown)
export const AlignStartVerticalIcon = icon(AlignStartVertical)
export const AlignCenterVerticalIcon = icon(AlignCenterVertical)
export const AlignEndVerticalIcon = icon(AlignEndVertical)
export const AlignStartHorizontalIcon = icon(AlignStartHorizontal)
export const AlignCenterHorizontalIcon = icon(AlignCenterHorizontal)
export const AlignEndHorizontalIcon = icon(AlignEndHorizontal)
export const FlipHorizontal2Icon = icon(FlipHorizontal2)
export const FlipVertical2Icon = icon(FlipVertical2)
/** Rotation as an angle: two rays from a corner and the arc between them. */
export function RotationIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={ICON_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...sized(props)}
    >
      <path d="M20 19H4l11-14" />
      <path d="M11 19a7 7 0 0 0-2.67-5.5" />
    </svg>
  )
}
export const DropletIcon = icon(Droplet)
/** Stroke width as three rules, thin to thick. */
export function StrokeWidthIcon(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden {...sized(props)}>
      <path d="M4 6h16" strokeWidth={1.2} />
      <path d="M4 12h16" strokeWidth={2.4} />
      <path d="M4 18h16" strokeWidth={3.6} />
    </svg>
  )
}
export const BracesIcon = icon(Braces)
export const PaletteIcon = icon(Palette)
export const BlendIcon = icon(Blend)
export const RulerIcon = icon(Ruler)
export const SpaceIcon = icon(Space)
/** Corner radius as one rounded corner, a stroke running up and turning right. */
export function RadiusIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={ICON_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...sized(props)}
    >
      <path d="M5 19v-7a7 7 0 0 1 7-7h7" />
    </svg>
  )
}
export const AlignLeftIcon = icon(AlignLeft)
export const AlignCenterIcon = icon(AlignCenter)
export const AlignRightIcon = icon(AlignRight)
export const AlignJustifyIcon = icon(AlignJustify)
export const LinkIcon = drawn(
  'link',
  <>
    <path d="M10 14a4.4 4.4 0 0 0 6.2 0l3-3A4.4 4.4 0 0 0 13 4.8l-1 1" />
    <path d="M14 10a4.4 4.4 0 0 0-6.2 0l-3 3A4.4 4.4 0 0 0 11 19.2l1-1" />
  </>,
)
export const UnlinkIcon = icon(Unlink)
export const UnplugIcon = icon(Unplug)
/** Lucide dropped its brand marks; this is its last GitHub outline, kept on
 *  the same grid and stroke as the rest of the set. */
export function GithubIcon(props: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={ICON_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...sized(props)}
    >
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </svg>
  )
}
/** Reload: the open ring a reload turns through, which spins while it runs
 *  (no arrowhead on it, Abyss rule 4). */
export const ReloadIcon = icon(LoaderCircle)
/** A page opened in its own window or tab (no arrow: Abyss rule 4). */
export const NewWindowIcon = icon(AppWindow)
export const PulseIcon = icon(Activity)
export const BellIcon = icon(Bell)
/** Ask, and anything handed to an agent: a large spark and a small one. */
export const SparkIcon = drawn(
  'ask',
  <>
    <path d="M11 3.5l1.8 4.9 4.9 1.8-4.9 1.8L11 16.9l-1.8-4.9-4.9-1.8 4.9-1.8z" />
    <path d="M18.5 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
  </>,
)
/** the model duel: two models side by side on one brief */
export const DuelIcon = drawn(
  'duel',
  <>
    <rect x="3.5" y="5" width="7.3" height="14" rx="2" />
    <rect x="13.2" y="5" width="7.3" height="14" rx="2" />
  </>,
)
/** a favourite: outlined, filled (`fill-current`) once it is one */
export const StarIcon = drawn(
  'star',
  <path d="M12 4l2.45 5.05 5.55.78-4.03 3.9.97 5.52L12 16.62l-4.94 2.63.97-5.52-4.03-3.9 5.55-.78z" />,
)
export const SearchIcon = drawn(
  'search',
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M20 20l-4.2-4.2" />
  </>,
)
export const PlusIcon = icon(Plus)
export const CollapseAllIcon = icon(ChevronsDownUp)
export const PanelLeftIcon = icon(PanelLeft)
export const PanelCollapseIcon = icon(PanelLeftClose)
export const PanelExpandIcon = icon(PanelLeftOpen)
export const PanelCollapseRightIcon = icon(PanelRightClose)
/** the canvas panels' two layouts (Settings → Appearance) */
export const PanelsFloatingIcon = icon(PictureInPicture2)
export const PanelsDockedIcon = icon(PanelsLeftRight)
export const LayersIcon = drawn(
  'layers',
  <>
    <path d="M12 3.5l8.5 4.7L12 13 3.5 8.2z" />
    <path d="M3.5 12.3L12 17l8.5-4.7M3.5 16.3L12 21l8.5-4.7" />
  </>,
)
export const FrameIcon = drawn('frame', <path d="M8 4v16M16 4v16M4 8h16M4 16h16" />)
/** a page of the canvas, in the Layers panel's Pages list */
export const PageIcon = icon(File)
/** a PDF document, the Export modal's PDF destination */
export const PdfIcon = icon(FileText)
/** a rectangle: the bar's tool, and a box in the Layers panel */
export const BoxIcon = drawn('rect', <rect x="4.5" y="6" width="15" height="12" rx="1.5" />)
export const TextIcon = drawn(
  'text',
  <>
    <path d="M12 4.5V20" />
    <path d="M5 4.5h14" />
    <path d="M9 20h6" />
  </>,
)
export const TextSizeIcon = TextIcon
export const ImageIcon = drawn(
  'image',
  <>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
    <circle cx="9" cy="10" r="1.7" />
    <path d="M20.5 16l-5-5-9 8.5" />
  </>,
)
export const VectorIcon = icon(PenTool)
/** the Mark tool: review ink drawn over screens (the pencil of the Abyss bar) */
export const MarkIcon = drawn(
  'pen',
  <>
    <path d="M4.5 19.5l1.1-4.2L15.7 5.2a2 2 0 0 1 2.8 0l.3.3a2 2 0 0 1 0 2.8L8.7 18.4z" />
    <path d="M13.6 7.3l3.1 3.1" />
  </>,
)
/** Review Ink's eraser: takes back the last mark */
export const EraserIcon = drawn(
  'eraser',
  <>
    <path d="M9 19.5h10.5" />
    <path d="M5.7 15.5l8.4-8.4a2 2 0 0 1 2.8 0l1.9 1.9a2 2 0 0 1 0 2.8l-7.5 7.7H9.6z" />
  </>,
)
/** Stop a run: the small filled square */
export const StopIcon = drawn(
  'stop',
  <rect x="7" y="7" width="10" height="10" rx="2.2" fill="currentColor" stroke="none" />,
)
/** Talk: dictation into the Ask composer */
export const MicIcon = drawn(
  'mic',
  <>
    <rect x="9" y="3" width="6" height="11.5" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </>,
)
export const PlayIcon = drawn('play', <path d="M7.5 5v14l11.5-7z" />)
export const PauseIcon = icon(Pause)
export const SkipBackIcon = icon(SkipBack)
export const ClapperboardIcon = icon(Clapperboard)
export const ChevronLeftIcon = icon(ChevronLeft)
export const ChevronUpIcon = icon(ChevronUp)
/** Flex direction: children side by side, or stacked */
export const RowDirectionIcon = icon(Columns3)
export const ColumnDirectionIcon = icon(Rows3)
/** a place on the page to go to (scroll-to in a prototype) */
export const TargetIcon = icon(Crosshair)
export const GridIcon = drawn(
  'grid',
  <>
    <rect x="4" y="4" width="6.5" height="6.5" rx="1.6" />
    <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" />
    <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" />
    <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" />
  </>,
)
export const HomeIcon = drawn(
  'home',
  <path d="M4.5 10.5L12 4.5l7.5 6V19a1 1 0 0 1-1 1H15v-5.5H9V20H5.5a1 1 0 0 1-1-1z" />,
)
export const ListIcon = icon(Menu)
/** the list view of a page of covers: a picture's column, then its words */
export const ListViewIcon = drawn(
  'list-view',
  <>
    <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
    <path d="M9.5 4.5v15" />
  </>,
)
export const UserIcon = icon(User)
export const UsersIcon = drawn(
  'users',
  <>
    <circle cx="9" cy="8.5" r="3.3" />
    <path d="M3.5 19.5c.8-3.2 3-4.8 5.5-4.8s4.7 1.6 5.5 4.8" />
    <path d="M15.5 5.4a3.3 3.3 0 0 1 0 6.2M17.2 14.9c1.6.6 2.7 2 3.3 4.6" />
  </>,
)
export const ClockIcon = drawn(
  'clock',
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </>,
)
/** a prototype interaction's delay */
export const DelayIcon = icon(Hourglass)
/** a prototype transition's duration */
export const DurationIcon = icon(Timer)
export const GearIcon = icon(Settings)
export const ShieldIcon = icon(Shield)
export const HelpIcon = icon(CircleHelp)
export const KeyIcon = drawn(
  'key',
  <>
    <circle cx="8" cy="15.5" r="3.8" />
    <path d="M10.8 12.7l8.7-8.7M16.5 7l2.5 2.5M14 9.5l2 2" />
  </>,
)
/** Log out: the open door, without the arrow leaving it (Abyss rule 4). */
export const LogOutIcon = icon(DoorOpen)
export const AttachmentIcon = drawn(
  'clip',
  <path d="M19.5 11.5l-7.6 7.6a4.8 4.8 0 0 1-6.8-6.8l8.2-8.2a3.2 3.2 0 0 1 4.5 4.5l-8.2 8.2a1.6 1.6 0 0 1-2.3-2.3l7.6-7.6" />,
)
export const BrainIcon = icon(Brain)
/** a shared workspace — the org's building */
export const BuildingIcon = icon(Building2)
export const CreditCardIcon = icon(CreditCard)
export const LockIcon = icon(Lock)
export const LockOpenIcon = icon(LockOpen)
export const DesktopIcon = icon(Monitor)
/** Save a file to disk: every export and download (no arrow into a tray,
 *  Abyss rule 4). */
export const SaveIcon = icon(Save)
/** A new version of the app or the server, ready to install. */
export const UpdateIcon = icon(Package)
export const PuzzleIcon = icon(Puzzle)
/* the theme switch: sun for light, moon for dark */
export const SunIcon = drawn(
  'sun',
  <>
    <circle cx="12" cy="12" r="3.8" />
    <path d="M12 3v1.8M12 19.2V21M3 12h1.8M19.2 12H21M5.6 5.6l1.3 1.3M17.1 17.1l1.3 1.3M5.6 18.4l1.3-1.3M17.1 6.9l1.3-1.3" />
  </>,
)
export const MoonIcon = icon(Moon)

/* the editor chrome's own glyphs */
export const FolderIcon = icon(Folder)
export const BookOpenIcon = icon(BookOpen)
/** Design libraries: the rail row and the gallery. */
export const LibraryIcon = drawn('library', <path d="M5 4.5v15M9.5 4.5v15M14 5l4.6 14.5" />)
export const SlidersIcon = icon(SlidersHorizontal)
/** How a prototype screen is scaled to the viewer (the player's scaling menu):
 *  a screen and a smaller one inside it, no resize arrow (Abyss rule 4). */
export const ScalingIcon = icon(Proportions)
export const HandIcon = drawn(
  'hand',
  <path d="M8.2 12.5V6.2a1.4 1.4 0 0 1 2.8 0v4.6M11 10.2V4.9a1.4 1.4 0 0 1 2.8 0v5.3M13.8 10.4V6.4a1.4 1.4 0 0 1 2.8 0v7.2c0 4-2.6 6.9-6.4 6.9-2.5 0-4-1.2-5.2-3.1l-1.6-2.6a1.4 1.4 0 0 1 2.3-1.6l1.9 2.3" />,
)
export const ZoomInIcon = icon(ZoomIn)
/** the select tool's arrow */
export const CursorIcon = drawn('select', <path d="M5 3.8l13.6 6.3-6 1.9-2 6z" />)
export const PointerIcon = CursorIcon
/** comments: the round bubble, as on the side panel's Comments tab in the design */
export const CommentIcon = drawn('comment', <path d="M4.5 19.5l1-3.8A8.5 8.5 0 1 1 8.3 18.5z" />)
export const CodeIcon = icon(CodeXml)
export const EditIcon = icon(Pencil)
export const EyeIcon = icon(Eye)
export const EyeClosedIcon = icon(EyeOff)
export const CircleIcon = drawn('circle', <circle cx="12" cy="12" r="7.5" />)
/** a web page — the import-a-site tool, and the community gallery */
export const WebIcon = drawn(
  'globe',
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.4 2.5 3.4 5.3 3.4 8.5s-1 6-3.4 8.5c-2.4-2.5-3.4-5.3-3.4-8.5s1-6 3.4-8.5z" />
  </>,
)
/** a live app broadcasting its screens — the design-sync import */
export const RadioTowerIcon = icon(RadioTower)
export const MinusIcon = icon(Minus)

/* the signed-in home: its rail, suggestion chips and composer */
/** a new workspace — a folder with a plus */
export const FolderPlusIcon = icon(FolderPlus)
/** automations: two linked steps */
export const WorkflowIcon = icon(Workflow)
/** the app's Automations and Community, in the rail and the Home menu */
export const ZapIcon = drawn('zap', <path d="M13 3.5L5.5 13.5h6L10.5 20.5l8-10h-6z" />)
export const CompassIcon = drawn(
  'compass',
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M15.3 8.7l-1.9 4.7-4.7 1.9 1.9-4.7z" />
  </>,
)
/** the app's Settings, wherever it is offered: the rail's foot, the account
 *  menu, the editor's main menu. A workspace's own settings keep the gear. */
export const SettingsIcon = drawn(
  'sliders',
  <>
    <path d="M4 7.5h9.5M18 7.5h2M4 16.5h3.5M12 16.5h8" />
    <circle cx="15.8" cy="7.5" r="2.2" />
    <circle cx="9.8" cy="16.5" r="2.2" />
  </>,
)
export const ServerIcon = icon(Server)
/** integrations: building blocks */
export const BlocksIcon = icon(Blocks)
/* a component's main and its instances, the one glyph that marks them */
export const ComponentIcon = icon(LucideComponent)
/** connect an agent: a plus in a ring */
export const CirclePlusIcon = icon(CirclePlus)
export const CircleDotIcon = icon(CircleDot)
/** add an image from disk: the picture with a plus (no upload arrow) */
export const ImagePlusIcon = icon(ImagePlus)
export const CalendarIcon = icon(Calendar)
/* prototypes: the editor's Prototype mode, a flow's start, the player's hotspot hint */
export const PrototypeIcon = icon(MousePointerClick)
/** the tool rail's mode switch: drawing and editing, or wiring up the flow */
export const EditModeIcon = icon(PencilRuler)
export const PrototypeModeIcon = icon(Route)
export const FlowStartIcon = icon(Flag)
export const HotspotIcon = icon(SquareMousePointer)
/** review comments: the square bubble */
/** draft a page: a page skeleton */
export const LayoutTemplateIcon = icon(LayoutTemplate)
/** the ⌘ key, in shortcut hints */

/* The editor's "…" and Diazo mark menus lead every row with a glyph, and
   rule 4 keeps arrows out of the chrome: undo and redo are a step back and a
   step forward, import a page joining the canvas, export a stack of images. */
export const UndoStepIcon = icon(StepBack)
export const RedoStepIcon = icon(StepForward)
export const KeyboardIcon = icon(Keyboard)
export const InfoIcon = icon(Info)
export const AddFileIcon = icon(FilePlus2)
export const ImagesIcon = icon(Images)
