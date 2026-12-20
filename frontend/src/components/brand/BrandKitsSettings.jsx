import { useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useSession } from '../../services/session.js';
import { loadBrandLogo, loadBrandProxy, useBrandStudio } from '../../hooks/useBrandStudio.js';
import { BRAND_TEMPLATES, createTemplateState } from '../../config/brandTemplates.js';
import BrandKitForm from './BrandKitForm.jsx';
import { Card } from '../ui/Surfaces.jsx';
import { Icon } from '../ui/Identity.jsx';

export default function BrandKitsSettings() {
  const token = useSession((s) => s.token);
  const loadLogo = useCallback((key, signal) => loadBrandLogo(token, key, signal), [token]);
  const loadProxy = useCallback((id, signal) => loadBrandProxy(token, id, signal), [token]);
  const studio = useBrandStudio(token, loadLogo, loadProxy, '');
  const templateState = studio.kit?.template ?? createTemplateState(BRAND_TEMPLATES[0]);

  return (
    <Card className="settings-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2>Brand Kits &amp; Watermarks</h2>
          <p className="text-sm">Manage reusable channel colors, PNG logos, and corner watermark settings applied to generated Shorts.</p>
        </div>
        <Link to="/brand-studio" className="text-sm underline">
          Advanced Brand &amp; Thumbnail Templates (Legacy)
        </Link>
      </div>
      {studio.error && (
        <p className="brand-error mt-2" role="alert">
          <Icon name="close" size={15} /> {studio.error}
        </p>
      )}
      <div className="mt-3">
        <BrandKitForm studio={{ ...studio, templateState }} />
      </div>
    </Card>
  );
}
