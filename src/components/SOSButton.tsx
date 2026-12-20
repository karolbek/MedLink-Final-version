import { useEffect, useState } from 'react';
import { PhoneCall, X, Hospital as HospitalIcon, Pill } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useApp } from '@/lib/AppContext';
import type { Hospital } from '@/lib/types';

export default function SOSButton() {
  const { sosOpen: open, setSosOpen: setOpen } = useApp();
  const [hospitals, setHospitals] = useState<Hospital[]>([]);

  useEffect(() => {
    if (!open) return;
    (async () => {
      const { data, error } = await supabase
        .from('hospitals')
        .select('*')
        .eq('is_247', true)
        .order('rating', { ascending: false })
        .limit(6);
      if (!error && data) setHospitals(data as Hospital[]);
    })();
  }, [open]);

  return (
    <>
      <div className="fixed bottom-5 right-5 z-[500] flex flex-col items-end gap-3">
        {open && (
          <div className="w-72 animate-scale-in overflow-hidden rounded-2xl bg-white shadow-card-hover ring-1 ring-slate-100">
            <div className="flex items-center justify-between bg-red-500 px-4 py-3">
              <p className="flex items-center gap-2 text-sm font-bold text-white">
                <PhoneCall size={16} /> Shoshilinch raqamlar
              </p>
              <button
                onClick={() => setOpen(false)}
                className="rounded-full p-1 text-white/80 hover:bg-white/20"
                aria-label="Yopish"
              >
                <X size={16} />
              </button>
            </div>
            <div className="divide-y divide-slate-100">
              <a href="tel:103" className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-red-50">
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-red-100 text-red-600 font-extrabold text-xs">
                  103
                </span>
                <div>
                  <p className="text-sm font-semibold text-slate-800">Tez yordam</p>
                  <p className="text-xs text-slate-500">Bemorning holati og‘ir bo‘lsa</p>
                </div>
              </a>
              <a href="tel:105" className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-red-50">
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-orange-100 text-orange-600 font-extrabold text-xs">
                  105
                </span>
                <div>
                  <p className="text-sm font-semibold text-slate-800">Yong‘in xavfsizligi</p>
                  <p className="text-xs text-slate-500">Yong‘in chiqqanda</p>
                </div>
              </a>
              {hospitals.slice(0, 3).map((h) => (
                <a
                  key={h.id}
                  href="tel:+998712147171"
                  onClick={(e) => e.preventDefault()}
                  className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-slate-50"
                >
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-primary-50 text-primary-600">
                    {h.type === 'public' ? <HospitalIcon size={18} /> : <Pill size={18} />}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-slate-800">{h.name}</p>
                    <p className="text-xs text-slate-500">Navbatchi — {h.phone}</p>
                  </div>
                </a>
              ))}
            </div>
          </div>
        )}
        <button
          onClick={() => setOpen(!open)}
          className={`flex items-center gap-2 rounded-full px-5 py-3.5 text-sm font-bold text-white shadow-xl transition-all hover:scale-105 active:scale-95 ${
            open ? 'bg-slate-800 shadow-slate-800/30' : 'animate-pulse-sos bg-red-500 shadow-red-500/40'
          }`}
          aria-label="Tez yordam — 103"
        >
          <PhoneCall size={18} />
          103 Tez yordam
        </button>
      </div>
    </>
  );
}
