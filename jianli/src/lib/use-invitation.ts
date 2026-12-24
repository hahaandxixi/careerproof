import { useEffect, useState } from "react";

// Fragments never reach server access logs. Keep the secret only for this visit.
export function useInvitation() {
  const [invitation, setInvitation] = useState<string | null>(null);
  useEffect(() => {
    const take = () => {
      const { hash, pathname } = window.location;
      if (!hash.startsWith("#invite=")) return;
      window.history.replaceState(window.history.state, "", pathname);
      const code = hash.slice("#invite=".length);
      setInvitation(/^[A-Z2-9-]{20,64}$/.test(code) ? code : "");
    };
    take();
    window.addEventListener("hashchange", take);
    return () => window.removeEventListener("hashchange", take);
  }, []);
  return invitation;
}
