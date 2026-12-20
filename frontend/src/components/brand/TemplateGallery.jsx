import { useState } from 'react';
import { BRAND_TEMPLATES } from '../../config/brandTemplates.js';
import { Icon } from '../ui/Identity.jsx';
import { Button } from '../ui/Surfaces.jsx';
import TemplateRenderer from './TemplateRenderer.jsx';
import '../../styles/brand-templates.css';

const CATEGORIES = ['All', 'Editorial', 'Social', 'Cinema', 'Minimal', 'Impact', 'Collage'];

export default function TemplateGallery({ selectedId, onSelect, mediaSrc, isVideo }) {
  const [category, setCategory] = useState('All');

  const visible = category === 'All'
    ? BRAND_TEMPLATES
    : BRAND_TEMPLATES.filter(t => t.category === category);

  return (
    <section className="tpl-gallery-panel" aria-label="Template library">
      <header className="tpl-gallery-head">
        <div className="tpl-gallery-title">
          <Icon name="layers" size={18} />
          <h2>Template Library</h2>
          <span className="tpl-preview-only-pill">15 renderable presets</span>
        </div>

        <div className="tpl-gallery-filters" role="group" aria-label="Filter templates by category">
          {CATEGORIES.map(cat => (
            <Button
              key={cat}
              type="button"
              variant={category === cat ? 'primary' : 'ghost'}
              className="tpl-cat-btn"
              aria-pressed={category === cat}
              onClick={() => setCategory(cat)}
            >
              {cat}
            </Button>
          ))}
        </div>
      </header>

      <div className="tpl-gallery-grid" role="listbox" aria-label="Creator templates">
        {visible.map(template => {
          const isSelected = template.id === selectedId;
          return (
            <button
              key={template.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-selected={isSelected ? 'true' : undefined}
              className="tpl-card"
              onClick={() => onSelect(template)}
              title={template.description}
            >
              <div className="tpl-card-thumb">
                <TemplateRenderer
                  template={template}
                  mediaSrc={mediaSrc}
                  isVideo={isVideo}
                  compact
                />
              </div>
              <div className="tpl-card-meta">
                <strong>{template.name}</strong>
                <small>{template.category} · {template.typography.headlineFont}</small>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
