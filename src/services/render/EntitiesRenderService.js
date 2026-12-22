import L, {LatLngBounds} from "leaflet";
import "leaflet.markercluster";
import EntityConfig from "../../configs/EntityConfig";
import Entity from "../../models/Entity";
import Logger from "../../util/Logger";
import HaMapUtilities from "../../util/HaMapUtilities";
import HaDateRangeService from "../HaDateRangeService";
import HaLinkedEntityService from "../HaLinkedEntityService";
import HaHistoryService from "../HaHistoryService";
import FocusFollowConfig from "../../configs/FocusFollowConfig";
import { checkConditionsMet, extractScreenMediaQueries } from "../../util/ConditionEvaluator";


export default class EntitiesRenderService {

  /** @type {[Entity]} */
  entities = [];
  /** @type {[EntityConfig]} */
  entityConfigs = [];
  /** @type {object} */
  hass;
  /** @type {Map} */
  map;
  /** @type {boolean} */
  isDarkMode = false;
  /** @type {HaDateRangeService} */
  dateRangeManager;
  /** @type {HaLinkedEntityService} */
  linkedEntityService;
  /** @type {HaHistoryService} */
  historyService;
  /** @type {FocusFollowConfig} */
  focusFollowConfig;
  /** @type {L.MarkerClusterGroup} */
  markerClusterGroup;
  /** @type {boolean} */
  clusterMarkers;
  /** @type {boolean} */
  isFollowPaused = false;
  /** @type {boolean} */
  isFollowManuallyPaused = false;
  /** @type {number|null} */
  _followPauseTimer = null;
  /** @type {boolean} */
  _isAutoFitting = false;
  /** @type {string|null} */
  _lastFollowViewKey = null;

  /** @type {{entity?: string, x?: number, y?: number}|null} */
  focusCenter = null;
  /** @type {Array} */
  geoLocationSources = [];
  /** @type {object|null} */
  entityFilter = null;
  /** @type {object} */
  entityDefaults = {};
  /** @type {Array<object>} */
  conditions = [];
  /** @type {Array<{ mql: MediaQueryList, listener: () => void }>} */
  _mediaQueryListeners = [];
  /** @type {Array<Entity>|null} */
  _staticEntities = null;
  /** @type {Map<string, {entity: Entity, ruleIndex: number}>} */
  _dynamicGeoEntities = new Map();
  /** @type {object|null} */
  _lastGeoStates = null;
  /** @type {Map<string, {entity: Entity, ruleIndex: number}>} */
  _filteredEntities = new Map();
  /** @type {object|null} */
  _lastFilterStates = null;

  constructor(map, hass, focusFollowConfig, entityConfigs, linkedEntityService, dateRangeManager, historyService, isDarkMode, clusterMarkers = true, focusCenter = null, geoLocationSources = [], entityDefaults = {}, entityFilter = null, conditions = [], clusterOptions = {}) {
    this.map = map;
    this.hass = hass;
    this.focusFollowConfig = focusFollowConfig;
    this.entityConfigs = entityConfigs;
    this.linkedEntityService = linkedEntityService;
    this.dateRangeManager = dateRangeManager;
    this.historyService = historyService;
    this.isDarkMode = isDarkMode;
    this.clusterMarkers = clusterMarkers;
    this.clusterOptions = clusterOptions;
    this.focusCenter = focusCenter;
    this.geoLocationSources = geoLocationSources ?? [];
    this.entityDefaults = entityDefaults ?? {};
    this.entityFilter = entityFilter ?? null;
    this.conditions = Array.isArray(conditions) ? conditions : [];
  }

  setup() {
    // Initialize marker cluster group if clustering is enabled
    Logger.debug("[EntitiesRenderService] Clustering enabled: " + this.clusterMarkers);
    if (this.clusterMarkers) {
      this.markerClusterGroup = this._createClusterGroup();
      this.map.addLayer(this.markerClusterGroup);
      Logger.debug("[EntitiesRenderService] Marker cluster group created and added to map");
    }

    this._staticEntities = this.entityConfigs
      .filter((configEntity) => this._isEntityConditionMet(configEntity))
      .map((configEntity) => this._createEntity(configEntity))
      .filter((entity) => entity);
    this._rebuildEntitiesList();
    this._syncGeoLocationEntities(true);
    this._syncFilteredEntities(true);

    this._setupMediaQueryListeners();

    if (!this.focusFollowConfig.isNone && this.focusFollowConfig.hasPause) {
      this._setupFollowPauseListeners();
    }
    if (this.focusCenter?.visibleArea) {
      this._setupVisibleFitListeners();
    }
  }

  _setupVisibleFitListeners() {
    this._visibleFitTargets = [window];
    for (let node = this.map.getContainer().parentNode; node; node = node.parentNode ?? node.host) {
      if (node.nodeType === 1) this._visibleFitTargets.push(node);
    }
    if (window.visualViewport) this._visibleFitTargets.push(window.visualViewport);
    this._scheduleVisibleFit = () => {
      if (this._visibleFitFrame != null) return;
      this._visibleFitFrame = window.requestAnimationFrame(() => {
        this._visibleFitFrame = null;
        if (this.isFollowEffectivelyPaused) return;
        const options = this._visibleFitOptions();
        if (!options) return;
        const key = JSON.stringify(options);
        if (key !== this._lastVisibleFitKey) {
          this._lastVisibleFitKey = key;
          this.updateInitialView({ animate: false });
        }
      });
    };
    for (const target of this._visibleFitTargets) {
      target.addEventListener("scroll", this._scheduleVisibleFit, { passive: true });
    }
    window.addEventListener("resize", this._scheduleVisibleFit, { passive: true });
    window.visualViewport?.addEventListener("resize", this._scheduleVisibleFit, { passive: true });
  }

  _visibleFitOptions() {
    const container = this.map.getContainer();
    const rect = container.getBoundingClientRect();
    const viewport = window.visualViewport;
    let left = Math.max(rect.left, viewport?.offsetLeft ?? 0);
    let top = Math.max(rect.top, viewport?.offsetTop ?? 0);
    let right = Math.min(rect.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth));
    let bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight));
    for (let node = container.parentNode; node; node = node.parentNode ?? node.host) {
      if (node.nodeType !== 1) continue;
      const style = window.getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
        left = Math.max(left, bounds.left + node.clientLeft);
        right = Math.min(right, bounds.left + node.clientLeft + node.clientWidth);
      }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
        top = Math.max(top, bounds.top + node.clientTop);
        bottom = Math.min(bottom, bounds.top + node.clientTop + node.clientHeight);
      }
    }
    const padding = this.focusCenter?.padding ?? 0;
    if (right - left <= 2 * padding || bottom - top <= 2 * padding) return null;
    return {
      paddingTopLeft: [left - rect.left + padding, top - rect.top + padding],
      paddingBottomRight: [rect.right - right + padding, rect.bottom - bottom + padding],
    };
  }

  _createEntity(configEntity) {
    try {
      const entity = new Entity(
        configEntity,
        this.hass,
        this.map,
        this.historyService,
        this.dateRangeManager,
        this.linkedEntityService,
        this.isDarkMode
      );

      entity.setup(this.markerClusterGroup);

      return entity;
    } catch (e) {
      if (configEntity.ignoreIfUnavailable) {
        Logger.debug("Entity: " + configEntity.id + " skipped (ignore_if_unavailable)");
        return null;
      }

      Logger.error(
        "Entity: " + configEntity.id + " skipped due to missing data",
        e
      );

      HaMapUtilities.renderWarningOnMap(
        this.map,
        "Entity: " + configEntity.id + " could not be loaded. See console for details."
      );

      return null;
    }
  }

  reconfigure(entityConfigs, hass, changedEntityIds = new Set()) {
    this.hass = hass;

    const currentStatic = this._staticEntities ?? this.entities;
    const existingEntities = new Map(
      currentStatic.map((entity) => [entity.id, entity])
    );

    const nextStatic = [];

    entityConfigs.forEach((configEntity) => {
      const existingEntity = existingEntities.get(configEntity.id);
      const visible = this._isEntityConditionMet(configEntity);

      if (!visible) {
        if (existingEntity) {
          existingEntity.cleanup(this.markerClusterGroup);
          existingEntities.delete(configEntity.id);
        }
        return;
      }

      if (existingEntity && !changedEntityIds.has(configEntity.id)) {
        existingEntity.hass = hass;
        nextStatic.push(existingEntity);
        existingEntities.delete(configEntity.id);
        return;
      }

      if (existingEntity) {
        existingEntity.cleanup(this.markerClusterGroup);
        existingEntities.delete(configEntity.id);
      }

      const newEntity = this._createEntity(configEntity);

      if (newEntity) {
        nextStatic.push(newEntity);
      }
    });

    existingEntities.forEach((entity) => {
      entity.cleanup(this.markerClusterGroup);
    });

    this.entityConfigs = entityConfigs;
    this._staticEntities = nextStatic;
    this._rebuildEntitiesList();
    this._syncGeoLocationEntities(true);
    this._syncFilteredEntities(true);
    this._setupMediaQueryListeners();
    this._lastFollowViewKey = null;
  }

  _rebuildEntitiesList() {
    const staticIds = new Set((this.entityConfigs ?? []).map((cfg) => cfg.id));
    const staticList = this._staticEntities ?? this.entities.filter((e) => staticIds.has(e.id));
    this._staticEntities = staticList;
    this.entities = [
      ...staticList,
      ...Array.from(this._dynamicGeoEntities.values(), (entry) => entry.entity),
      ...Array.from(this._filteredEntities.values(), (entry) => entry.entity),
    ];
  }

  /**
   * Normalize a raw conditions field into an array.
   * @private
   * @param {Array<object>|object|null|undefined} raw
   * @returns {Array<object>}
   */
  _normalizeConditions(raw) {
    if (!raw) {
      return [];
    }
    return Array.isArray(raw) ? raw : [raw];
  }

  /**
   * Returns true if any card-level, entity-level, or dynamic-rule visibility conditions are set.
   * @private
   * @returns {boolean}
   */
  _hasAnyConditions() {
    if (this.conditions?.length > 0) {
      return true;
    }
    if (this.entityConfigs?.some((cfg) => cfg.conditions?.length > 0)) {
      return true;
    }
    if (this.geoLocationSources?.some((src) => this._normalizeConditions(src.options?.conditions).length > 0)) {
      return true;
    }
    if (this.entityFilter?.include?.some((rule) => this._normalizeConditions(rule.options?.conditions).length > 0)) {
      return true;
    }
    return false;
  }

  /**
   * Evaluate combined card-level and entity-level conditions for `configEntity`.
   * @private
   * @param {{ id: string, conditions?: Array<object> }} configEntity
   * @returns {boolean}
   */
  _isEntityConditionMet(configEntity) {
    const cardConds = this.conditions ?? [];
    const entConds = this._normalizeConditions(configEntity?.conditions);
    if (cardConds.length === 0 && entConds.length === 0) {
      return true;
    }
    if (cardConds.length > 0 && !checkConditionsMet(cardConds, this.hass, configEntity.id)) {
      return false;
    }
    if (entConds.length > 0 && !checkConditionsMet(entConds, this.hass, configEntity.id)) {
      return false;
    }
    return true;
  }

  /**
   * Dynamically show or hide static entities as their condition results change.
   * @private
   */
  _syncConditionalEntities() {
    if (!this._hasAnyConditions()) {
      return;
    }
    const currentStatic = this._staticEntities ?? this.entities;
    const activeById = new Map(currentStatic.map((e) => [e.id, e]));
    const nextStatic = [];
    let changed = false;

    for (const configEntity of (this.entityConfigs ?? [])) {
      const existing = activeById.get(configEntity.id);
      const visible = this._isEntityConditionMet(configEntity);

      if (visible) {
        if (existing) {
          nextStatic.push(existing);
          activeById.delete(configEntity.id);
        } else {
          const created = this._createEntity(configEntity);
          if (created) {
            nextStatic.push(created);
            changed = true;
          }
        }
      } else if (existing) {
        existing.cleanup?.(this.markerClusterGroup);
        activeById.delete(configEntity.id);
        changed = true;
      }
    }

    if (changed) {
      this._staticEntities = nextStatic;
      this._rebuildEntitiesList();
      this._lastFollowViewKey = null;
    }
  }

  /**
   * Watch media queries referenced by `screen` conditions so entities toggle live.
   * @private
   */
  _setupMediaQueryListeners() {
    this._cleanupMediaQueryListeners();
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const allConditions = [
      ...(this.conditions ?? []),
      ...(this.entityConfigs ?? []).flatMap((cfg) => cfg.conditions ?? []),
      ...(this.geoLocationSources ?? []).flatMap((src) => this._normalizeConditions(src.options?.conditions)),
      ...(this.entityFilter?.include ?? []).flatMap((rule) => this._normalizeConditions(rule.options?.conditions)),
    ];
    const queries = extractScreenMediaQueries(allConditions);
    for (const query of queries) {
      const mql = window.matchMedia(query);
      const listener = () => {
        this._syncConditionalEntities();
        this._syncGeoLocationEntities(true);
        this._syncFilteredEntities(true);
      };
      if (typeof mql?.addEventListener === "function") {
        mql.addEventListener("change", listener);
        this._mediaQueryListeners.push({ mql, listener });
      }
    }
  }

  /** @private */
  _cleanupMediaQueryListeners() {
    for (const { mql, listener } of this._mediaQueryListeners) {
      mql.removeEventListener?.("change", listener);
    }
    this._mediaQueryListeners = [];
  }

  /**
   * Synchronize dynamically discovered `geo_location.*` entities matching
   * configured `geo_location_sources` in place without rebuilding the map (#70).
   * @private
   * @param {boolean} [force]
   * @returns {boolean} True if any dynamic geo_location entities were added or removed
   */
  _syncGeoLocationEntities(force = false) {
    if (!this.geoLocationSources?.length) {
      return false;
    }

    const states = this.hass?.states ?? null;
    if (!force && states === this._lastGeoStates && !this._hasAnyConditions()) {
      return false;
    }
    this._lastGeoStates = states;

    const staticIds = new Set((this.entityConfigs ?? []).map((cfg) => cfg.id));
    const desired = new Map();

    if (states) {
      const entityIds = Object.keys(states).sort();
      for (const entityId of entityIds) {
        if (!entityId.startsWith("geo_location.") || staticIds.has(entityId)) {
          continue;
        }
        const stateObj = states[entityId];
        for (let i = 0; i < this.geoLocationSources.length; i++) {
          if (this.geoLocationSources[i].matches(entityId, stateObj)) {
            if (this._isEntityConditionMet({ id: entityId, conditions: this.geoLocationSources[i].options?.conditions })) {
              desired.set(entityId, i);
            }
            break;
          }
        }
      }
    }

    let changed = false;

    for (const [entityId, entry] of this._dynamicGeoEntities.entries()) {
      if (!desired.has(entityId) || desired.get(entityId) !== entry.ruleIndex) {
        entry.entity.cleanup?.(this.markerClusterGroup);
        this._dynamicGeoEntities.delete(entityId);
        changed = true;
      }
    }

    for (const [entityId, ruleIndex] of desired.entries()) {
      if (!this._dynamicGeoEntities.has(entityId)) {
        const configEntity = this.geoLocationSources[ruleIndex].toEntityConfig(entityId, this.entityDefaults);
        const entity = this._createEntity(configEntity);
        if (entity) {
          this._dynamicGeoEntities.set(entityId, { entity, ruleIndex });
          changed = true;
        }
      }
    }

    if (changed) {
      this._rebuildEntitiesList();
      this._lastFollowViewKey = null;
    }

    return changed;
  }

  /**
   * Synchronize dynamically matched wildcard / filter entities against live
   * `hass.states` in place without rebuilding the Leaflet map (#183).
   * @private
   * @param {boolean} [force]
   * @returns {boolean} True if matched entities changed
   */
  _syncFilteredEntities(force = false) {
    if (!this.entityFilter?.hasRules) {
      return false;
    }

    const states = this.hass?.states ?? null;
    if (!force && states === this._lastFilterStates && !this._hasAnyConditions()) {
      return false;
    }
    this._lastFilterStates = states;

    const staticIds = new Set((this.entityConfigs ?? []).map((cfg) => cfg.id));
    const desired = new Map();

    if (states) {
      const entityIds = Object.keys(states).sort();
      for (const entityId of entityIds) {
        if (staticIds.has(entityId) || this._dynamicGeoEntities.has(entityId)) {
          continue;
        }
        const ruleIndex = this.entityFilter.matchRuleIndex(entityId);
        if (ruleIndex >= 0) {
          const ruleConds = this.entityFilter.include?.[ruleIndex]?.options?.conditions;
          if (this._isEntityConditionMet({ id: entityId, conditions: ruleConds })) {
            desired.set(entityId, ruleIndex);
          }
        }
      }
    }

    let changed = false;

    for (const [entityId, entry] of this._filteredEntities.entries()) {
      if (!desired.has(entityId) || desired.get(entityId) !== entry.ruleIndex) {
        entry.entity.cleanup?.(this.markerClusterGroup);
        this._filteredEntities.delete(entityId);
        changed = true;
      }
    }

    for (const [entityId, ruleIndex] of desired.entries()) {
      if (!this._filteredEntities.has(entityId)) {
        const configEntity = this.entityFilter.toEntityConfig(ruleIndex, entityId, this.entityDefaults);
        const entity = this._createEntity(configEntity);
        if (entity) {
          this._filteredEntities.set(entityId, { entity, ruleIndex });
          changed = true;
        }
      }
    }

    if (changed) {
      this._rebuildEntitiesList();
      this._lastFollowViewKey = null;
    }

    return changed;
  }

  _setupFollowPauseListeners() {
    this._pauseFollow = () => {
      if (this._isAutoFitting) { return; }
      this.isFollowPaused = true;
      if (this._followPauseTimer) {
        clearTimeout(this._followPauseTimer);
        this._followPauseTimer = null;
      }
    };

    this._scheduleResume = () => {
      if (this._isAutoFitting || this.isFollowManuallyPaused) { return; }
      if (this._followPauseTimer) {
        clearTimeout(this._followPauseTimer);
      }
      this._followPauseTimer = setTimeout(() => {
        this.isFollowPaused = false;
        this._followPauseTimer = null;
        if (!this.isFollowManuallyPaused) {
          this.updateInitialView();
        }
      }, this.focusFollowConfig.pauseMilliseconds);
    };

    this.map.on('mousedown', this._pauseFollow);
    this.map.on('dragstart', this._pauseFollow);
    this.map.on('zoomstart', this._pauseFollow);
    this.map.on('mouseup', this._scheduleResume);
    this.map.on('dragend', this._scheduleResume);
    this.map.on('zoomend', this._scheduleResume);
  }

  get isFollowEffectivelyPaused() {
    return this.isFollowPaused || this.isFollowManuallyPaused;
  }

  toggleFollowPause() {
    this.isFollowManuallyPaused = !this.isFollowManuallyPaused;
    if (this._followPauseTimer) {
      clearTimeout(this._followPauseTimer);
      this._followPauseTimer = null;
    }
    if (!this.isFollowManuallyPaused) {
      this.isFollowPaused = false;
      this._lastFollowViewKey = null;
      this.updateInitialView();
    }
    return this.isFollowManuallyPaused;
  }

  runAutoFit(fn) {
    this._isAutoFitting = true;
    const clear = () => {
      this._isAutoFitting = false;
    };
    this.map.once('moveend', clear);
    try {
      fn();
    } catch (e) {
      this.map.off?.('moveend', clear);
      this._isAutoFitting = false;
      throw e;
    }
  }

  setDarkMode(isDarkMode) {
    this.isDarkMode = Boolean(isDarkMode);
    this.entities.forEach((entity) => {
      entity.setDarkMode?.(this.isDarkMode);
    });
  }

  cleanup() {
    if (this._scheduleVisibleFit) {
      for (const target of this._visibleFitTargets) {
        target.removeEventListener("scroll", this._scheduleVisibleFit);
      }
      window.removeEventListener("resize", this._scheduleVisibleFit);
      window.visualViewport?.removeEventListener("resize", this._scheduleVisibleFit);
      if (this._visibleFitFrame != null) window.cancelAnimationFrame(this._visibleFitFrame);
      this._visibleFitFrame = null;
      this._scheduleVisibleFit = null;
    }
    if (this._followPauseTimer) {
      clearTimeout(this._followPauseTimer);
      this._followPauseTimer = null;
    }
    if (this._pauseFollow) {
      this.map.off('mousedown', this._pauseFollow);
      this.map.off('dragstart', this._pauseFollow);
      this.map.off('zoomstart', this._pauseFollow);
    }
    if (this._scheduleResume) {
      this.map.off('mouseup', this._scheduleResume);
      this.map.off('dragend', this._scheduleResume);
      this.map.off('zoomend', this._scheduleResume);
    }
    this._cleanupMediaQueryListeners();
    this.entities.forEach((entity) => {
      entity.cleanup?.(this.markerClusterGroup);
    });
    this._dynamicGeoEntities.clear();
    this._lastGeoStates = null;
    this._filteredEntities.clear();
    this._lastFilterStates = null;
  }

  async render(hass = this.hass) {
    this.hass = hass;
    this._syncConditionalEntities();
    const geoChanged = this._syncGeoLocationEntities();
    this._syncFilteredEntities(geoChanged);
    this.entities.forEach((ent) => {
      // Entity keeps the hass object from setup(); Lovelace replaces hass on
      // every state change, so without this the marker reads a stale snapshot
      // and never moves (#217).
      try {
        if (this.hass) {
          ent.hass = this.hass;
        }
        const res = ent.update(this.markerClusterGroup);
        if (res && typeof res.catch === 'function') {
          res.catch((e) => {
            Logger.error("Entity: " + ent.id + " failed to update", e);
          });
        }
      } catch (e) {
        Logger.error("Entity: " + ent.id + " failed to update", e);
      }
    });
    if (!this.focusFollowConfig.isNone && !this.isFollowEffectivelyPaused) {
      const followKey = this._computeFollowViewKey();
      if (followKey !== this._lastFollowViewKey) {
        this._lastFollowViewKey = followKey;
        this.updateInitialView();
      }
    }
  }

  _computeFollowViewKey() {
    const center = this._resolveFocusCenter();
    let key = center ? `${center[0]},${center[1]}` : "";
    for (let i = 0; i < this.entities.length; i++) {
      const ent = this.entities[i];
      if (!ent.config?.focusOnFit) continue;
      const ll = ent.latLng;
      if (ll) {
        key += `|${ll.lat ?? ll[0]},${ll.lng ?? ll[1]}`;
      }
      if (this.focusFollowConfig.includeHistory) {
        const entries = ent.historyManager?.history?.entries;
        const len = entries?.length ?? 0;
        if (len > 0) {
          const first = entries[0];
          const last = entries[len - 1];
          key += `:${len}:${first.latitude},${first.longitude},${first.timestamp}:${last.latitude},${last.longitude},${last.timestamp}`;
        } else {
          key += `:0`;
        }
      }
    }
    return key;
  }

  toggleClustering() {
    this.clusterMarkers = !this.clusterMarkers;

    if (this.clusterMarkers) {
      // Enable clustering
      this.markerClusterGroup = this._createClusterGroup();
      this.map.addLayer(this.markerClusterGroup);

      // Move all markers to cluster group
      this.entities.forEach((entity) => {
        entity._clusterGroup = this.markerClusterGroup;
        if (entity.marker && this.map.hasLayer(entity.marker)) {
          this.map.removeLayer(entity.marker);
          this.markerClusterGroup.addLayer(entity.marker);
        }
      });
    } else {
      // Disable clustering
      if (this.markerClusterGroup) {
        this.markerClusterGroup.clearLayers();
        this.map.removeLayer(this.markerClusterGroup);
        this.markerClusterGroup = null;
      }

      // Add all markers directly to map
      this.entities.forEach((entity) => {
        entity._clusterGroup = null;
        if (entity.marker && !this.map.hasLayer(entity.marker)) {
          entity.marker.addTo(this.map);
        }
      });
    }
  }

  _createClusterGroup() {
    const options = {
      showCoverageOnHover: false,
      removeOutsideVisibleBounds: false,
    };
    if (this.clusterOptions.radius != null) {
      options.maxClusterRadius = this.clusterOptions.radius;
    }
    if (this.clusterOptions.clickAction === "spiderfy") {
      options.zoomToBoundsOnClick = false;
      options.spiderfyOnMaxZoom = false;
      options.spiderfyOnEveryZoom = true;
      options.spiderfyDistanceMultiplier = 2.2;
    } else if (this.clusterOptions.clickZoom != null || this.focusCenter?.visibleArea) {
      options.zoomToBoundsOnClick = false;
      options.spiderfyOnMaxZoom = false;
    }
    const group = L.markerClusterGroup(options);
    if (this.clusterOptions.clickAction !== "spiderfy" && (this.clusterOptions.clickZoom != null || this.focusCenter?.visibleArea)) {
      group.on("clusterclick clusterkeypress", (event) => {
        if (event.type === "clusterkeypress" && event.originalEvent?.keyCode !== 13) return;
        const cluster = event.layer;
        const markers = cluster.getAllChildMarkers();
        const first = markers[0].getLatLng();
        const sameLocation = markers.every((marker) => marker.getLatLng().equals(first));
        const zoom = this.map.getZoom();
        const maxZoom = this.map.getMaxZoom();
        if (sameLocation || zoom >= maxZoom) {
          cluster.spiderfy();
        } else if (this.clusterOptions.clickZoom == null) {
          const visibleOptions = this._visibleFitOptions();
          if (!visibleOptions) {
            cluster.zoomToBounds();
          } else {
            const padding = L.point(visibleOptions.paddingTopLeft).add(L.point(visibleOptions.paddingBottomRight));
            const bounds = cluster.getBounds();
            if (this.map.getBoundsZoom(bounds, false, padding) <= zoom) {
              this._setClusterView(cluster.getLatLng(), zoom + 1, visibleOptions);
            } else {
              this.map.fitBounds(bounds, visibleOptions);
            }
          }
        } else {
          const visibleOptions = this.focusCenter?.visibleArea ? this._visibleFitOptions() : null;
          this._setClusterView(cluster.getLatLng(), Math.min(zoom + this.clusterOptions.clickZoom, maxZoom), visibleOptions);
        }
        if (event.originalEvent?.keyCode === 13) {
          this.map.getContainer().focus();
        }
      });
    }
    return group;
  }

  _setClusterView(latLng, zoom, visibleOptions) {
    if (visibleOptions) {
      const offset = L.point(visibleOptions.paddingBottomRight)
        .subtract(L.point(visibleOptions.paddingTopLeft)).divideBy(2);
      latLng = this.map.unproject(this.map.project(latLng, zoom).add(offset), zoom);
    }
    this.map.setView(latLng, zoom);
  }

  _resolveFocusCenter() {
    if (this.focusCenter?.entity && this.hass?.states?.[this.focusCenter.entity]) {
      const entityCoords = HaMapUtilities.getEntityLatLng(this.focusCenter.entity, this.hass.states);
      if (entityCoords) {
        return entityCoords;
      }
    }
    if (Number.isFinite(this.focusCenter?.x) && Number.isFinite(this.focusCenter?.y)) {
      return [this.focusCenter.x, this.focusCenter.y];
    }
    return null;
  }

  _getFitPoints(center = null) {
    const points = [];
    this.entities
      .filter((e) => e.config.focusOnFit)
      .forEach((e) => {
        if (e.latLng) {
          points.push(e.latLng);
        }
        if (this.focusFollowConfig.includeHistory) {
          const entries = e.historyManager?.history?.entries;
          if (entries) {
            entries.forEach((entry) => {
              points.push([entry.latitude, entry.longitude]);
            });
          }
        }
      });
    if (this.focusFollowConfig.hasRadius && center && typeof this.map?.distance === "function") {
      return points.filter((pt) => this.map.distance(center, pt) <= this.focusFollowConfig.radiusMeters);
    }
    return points;
  }

  updateInitialView(extraOptions = {}) {
    if(this.focusFollowConfig.isNone) {
      return;
    }
    if(this.isFollowEffectivelyPaused) {
      return;
    }
    const center = this._resolveFocusCenter();
    const points = this._getFitPoints(center);
    if(points.length === 0) {
      return;
    }

    if (this.focusFollowConfig.isZoomOnly && center) {
      const [cLat, cLng] = center;
      const symmetricPoints = [center];
      points.forEach((pt) => {
        const pLat = pt.lat ?? pt[0];
        const pLng = pt.lng ?? pt[1];
        symmetricPoints.push([pLat, pLng], [2 * cLat - pLat, 2 * cLng - pLng]);
      });
      const bounds = (new LatLngBounds(symmetricPoints)).pad(0.1);
      const padding = this.focusCenter?.padding ?? 0;
      const zoom = padding > 0
        ? this.map.getBoundsZoom(bounds, false, [padding * 2, padding * 2])
        : this.map.getBoundsZoom(bounds);
      this.runAutoFit(() => {
        this.map.setView(center, zoom);
      });
      Logger.debug("[EntitiesRenderService.updateInitialView]: Zoom-only fit around center to zoom " + zoom);
      return;
    }

    // If not, get bounds of all markers rendered
    const bounds = (new LatLngBounds(points)).pad(0.1);
    if(this.focusFollowConfig.isContains) {
      if(this.map.getBounds().contains(bounds)) {
        return;
      }
    }
    const padding = this.focusCenter?.padding ?? 0;
    const visibleOptions = this.focusCenter?.visibleArea ? this._visibleFitOptions() : null;
    if (this.focusCenter?.visibleArea && !visibleOptions) return;
    this.runAutoFit(() => {
      if (visibleOptions || padding > 0 || Object.keys(extraOptions).length > 0) {
        this.map.fitBounds(bounds, { ...(visibleOptions ?? (padding > 0 ? { padding: [padding, padding] } : {})), ...extraOptions });
      } else {
        this.map.fitBounds(bounds);
      }
    });
    Logger.debug("[EntitiesRenderService.updateInitialView]: Updating bounds to: " + points.join(","));
  }

  setInitialView() {
    const points = this._getFitPoints(this._resolveFocusCenter());
    if(points.length === 0) {
      return;
    }
    // If not, get bounds of all markers rendered
    const bounds = (new LatLngBounds(points)).pad(0.1);
    // Cap fitBounds zoom when the user explicitly configured `zoom`, or when
    // all points collapse to a single location (otherwise Leaflet zooms all the
    // way to the tile layer's maxZoom, e.g. 20, #271).
    const isSinglePoint = bounds.getNorthEast().equals(bounds.getSouthWest());
    const maxZoom = this.focusCenter?.hasExplicitZoom
      ? this.focusCenter.zoom
      : (isSinglePoint && this.focusCenter?.zoom != null ? this.focusCenter.zoom : null);
    const options = {};
    if (maxZoom != null) options.maxZoom = maxZoom;
    const visibleOptions = this.focusCenter?.visibleArea ? this._visibleFitOptions() : null;
    if (visibleOptions) Object.assign(options, visibleOptions);
    else if (this.focusCenter?.padding > 0) options.padding = [this.focusCenter.padding, this.focusCenter.padding];
    this.runAutoFit(() => {
      if (Object.keys(options).length > 0) {
        this.map.fitBounds(bounds, options);
      } else {
        this.map.fitBounds(bounds);
      }
    });
    Logger.debug("[EntitiesRenderService.setInitialView]: Setting initial view to: " + points.join(","));
  }
}