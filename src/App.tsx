import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AppProvider } from '@/lib/AppContext';
import Navbar from '@/components/Navbar';
import Footer from '@/components/Footer';
import SOSButton from '@/components/SOSButton';
import VoiceGestureAssistant from '@/components/VoiceGestureAssistant';
import Home from '@/pages/Home';
import Pharmacies from '@/pages/Pharmacies';
import Hospitals from '@/pages/Hospitals';
import HospitalDetail from '@/pages/HospitalDetail';
import MapView from '@/pages/MapView';

export default function App() {
  return (
    <AppProvider>
      <BrowserRouter>
        <div className="flex min-h-screen flex-col">
          <Navbar />
          <main className="flex-1">
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/pharmacies" element={<Pharmacies />} />
              <Route path="/hospitals" element={<Hospitals />} />
              <Route path="/hospitals/:id" element={<HospitalDetail />} />
              <Route path="/map" element={<MapView />} />
              <Route path="*" element={<Home />} />
            </Routes>
          </main>
          <Footer />
          <VoiceGestureAssistant />
          <SOSButton />
        </div>
      </BrowserRouter>
    </AppProvider>
  );
}
