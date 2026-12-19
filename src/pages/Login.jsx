import React, { useEffect, useState } from "react";
import { base44 } from "@/api/base44Client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UserRound, Loader2, Plus } from "lucide-react";
import AuthLayout from "@/components/AuthLayout";
import { appUrl } from '@/lib/appUrl';
import { safeReturnTo } from '@/lib/authReturnTo';

// No passwords: pick your name once and this browser remembers it.
export default function Login() {
  const [people, setPeople] = useState(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    base44.auth.people().then(setPeople).catch((e) => setError(e.message || "Couldn't load the names."));
  }, []);

  const done = () => { window.location.href = appUrl(safeReturnTo()); };

  const pick = async (id) => {
    setBusy(true);
    try { await base44.auth.chooseMe(id); done(); } catch (e) { setError(e.message); setBusy(false); }
  };

  const add = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { await base44.auth.addMe(name); done(); } catch (err) { setError(err.message); setBusy(false); }
  };

  return (
    <AuthLayout icon={UserRound} title="Who's working?" subtitle="Pick your name. This browser will remember it.">
      {error && <div className="mb-4 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">{error}</div>}
      {!people ? (
        <div className="flex justify-center py-6"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>
      ) : (
        <div className="grid gap-2 mb-6">
          {people.map((p) => (
            <Button key={p.id} variant="outline" className="h-12 justify-start text-base" disabled={busy} onClick={() => pick(p.id)}>
              <UserRound className="w-4 h-4 mr-3 text-muted-foreground" /> {p.full_name}
            </Button>
          ))}
        </div>
      )}
      <form onSubmit={add} className="flex gap-2">
        <Input placeholder="Someone new? Type a name" value={name} onChange={(e) => setName(e.target.value)} className="h-12" />
        <Button type="submit" className="h-12" disabled={busy || !name.trim()}><Plus className="w-4 h-4 mr-1" /> Add</Button>
      </form>
    </AuthLayout>
  );
}
