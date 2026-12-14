import { experimental_Icon as HostIcon } from "@get-bb/plugin-sdk/app";
import type { ComponentProps, ComponentType } from "react";

export type IconProps = ComponentProps<typeof HostIcon>;

interface LocalIconProps {
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
  "aria-label"?: string;
}

/** Lucide-style SmilePlus icon (not in BB's built-in host icon registry). */
export function SmilePlusIcon({
  className,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
}: LocalIconProps) {
  const hidden = ariaHidden ?? (ariaLabel ? undefined : true);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-icon-name="SmilePlus"
      className={className}
      aria-hidden={hidden}
      aria-label={ariaLabel}
    >
      <path d="M22 11v1a10 10 0 1 1-9-10" />
      <path d="M8 14s1.5 2 4 2 4-2 4-2" />
      <line x1="9" x2="9.01" y1="9" y2="9" />
      <line x1="15" x2="15.01" y1="9" y2="9" />
      <path d="M16 5h6" />
      <path d="M19 2v6" />
    </svg>
  );
}

/** Lucide-style ListChecks icon (not in BB's built-in host icon registry). */
export function ListChecksIcon({
  className,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
}: LocalIconProps) {
  const hidden = ariaHidden ?? (ariaLabel ? undefined : true);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-icon-name="ListChecks"
      className={className}
      aria-hidden={hidden}
      aria-label={ariaLabel}
    >
      <path d="m3 17 2 2 4-4" />
      <path d="m3 7 2 2 4-4" />
      <path d="M13 6h8" />
      <path d="M13 12h8" />
      <path d="M13 18h8" />
    </svg>
  );
}

/** Lucide-style Users icon (not in BB's built-in host icon registry). */
export function UsersIcon({
  className,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
}: LocalIconProps) {
  const hidden = ariaHidden ?? (ariaLabel ? undefined : true);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      data-icon-name="Users"
      className={className}
      aria-hidden={hidden}
      aria-label={ariaLabel}
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

const LOCAL_ICONS: Readonly<Record<string, ComponentType<LocalIconProps>>> = {
  SmilePlus: SmilePlusIcon,
  ListChecks: ListChecksIcon,
  Users: UsersIcon,
};

export function Icon(props: IconProps) {
  const Local = LOCAL_ICONS[props.name];
  if (Local) {
    return (
      <Local
        className={props.className}
        aria-hidden={props["aria-hidden"]}
        aria-label={props["aria-label"]}
      />
    );
  }
  return <HostIcon {...props} />;
}
