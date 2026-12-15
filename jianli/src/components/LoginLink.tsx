"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { authEntry, authReturnFromLocation } from "@/lib/auth-return";

type LoginLinkProps = {
  children: React.ReactNode; className?: string; register?: boolean;
};

export default function LoginLink({ children, className, register = false }: LoginLinkProps) {
  const pathname = usePathname();
  const entry = register ? "/register" : "/login";
  return <Suspense fallback={<Link className={className} href={authEntry(entry, pathname)}>{children}</Link>}>
    <AuthLinkAtLocation entry={entry} pathname={pathname} className={className}>{children}</AuthLinkAtLocation>
  </Suspense>;
}

function AuthLinkAtLocation({ entry, pathname, children, className }: Pick<LoginLinkProps, "children" | "className"> & {
  entry: "/login" | "/register"; pathname: string;
}) {
  const search = useSearchParams();
  const [location, setLocation] = useState<string | null>(pathname);
  useEffect(() => {
    const update = () => setLocation(authReturnFromLocation(window.location.pathname, window.location.search, window.location.hash));
    update(); window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, [pathname, search]);
  return <Link className={className} href={authEntry(entry, location)}>{children}</Link>;
}
