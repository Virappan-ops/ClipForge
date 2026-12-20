import * as DropdownMenu from '@animate-ui/react/primitives/radix-ui/dropdown-menu';
import { Dialog, Tooltip, AlertDialog } from 'radix-ui';
import { Icon } from './Identity.jsx';
import { Fade } from '@animate-ui/react/primitives/effects/fade';
import { useReducedMotion } from 'motion/react';
import { Button } from './Surfaces.jsx';

export function Reveal({ children }) {
  return useReducedMotion() ? <div>{children}</div> : <Fade transition={{ duration: 0.22 }}>{children}</Fade>;
}

// Animated DropdownMenu built on @animate-ui/react/primitives/radix-ui/dropdown-menu
export function Menu({ trigger, children }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="cf-pop" sideOffset={8} align="end" collisionPadding={12}>
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export const MenuItem = DropdownMenu.Item;
export const MenuSeparator = DropdownMenu.Separator;

export function ThemeMenu({ theme, setTheme }) {
  return (
    <Menu
      trigger={
        <Button type="button" variant="icon" aria-label={'Appearance: ' + theme}>
          <Icon name={theme} />
        </Button>
      }
    >
      <DropdownMenu.Label>Appearance</DropdownMenu.Label>
      <DropdownMenu.RadioGroup value={theme} onValueChange={setTheme}>
        {['system', 'light', 'dark'].map(value => (
          <DropdownMenu.RadioItem key={value} value={value}>
            <Icon name={value} />
            {value}
            <DropdownMenu.ItemIndicator>
              <Icon name="check" size={15} />
            </DropdownMenu.ItemIndicator>
          </DropdownMenu.RadioItem>
        ))}
      </DropdownMenu.RadioGroup>
    </Menu>
  );
}

export function Tip({ label, children }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="cf-tip" side="right" sideOffset={8}>{label}</Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function Sheet({ open, onOpenChange, children }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Trigger asChild>
        <Button type="button" variant="icon" className="mobile-trigger" aria-label="Open navigation">
          <Icon name="menu" />
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="cf-overlay" />
        <Dialog.Content className="cf-sheet" aria-describedby={undefined}>
          <Dialog.Title className="sr-only">Workspace navigation</Dialog.Title>
          <Dialog.Close asChild>
            <Button type="button" variant="icon" className="sheet-close" aria-label="Close navigation">
              <Icon name="close" />
            </Button>
          </Dialog.Close>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function Confirm({ open, onOpenChange, title, description, action, onConfirm }) {
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="cf-overlay" />
        <AlertDialog.Content className="cf-dialog">
          <AlertDialog.Title>{title}</AlertDialog.Title>
          <AlertDialog.Description>{description}</AlertDialog.Description>
          <div className="actions">
            <AlertDialog.Cancel asChild>
              <Button type="button" variant="secondary">Cancel</Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button type="button" variant="primary" onClick={onConfirm}>{action}</Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
