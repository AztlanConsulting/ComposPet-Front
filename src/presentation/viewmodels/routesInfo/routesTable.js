import { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { 
    GetAvailableWeeksUseCase, 
    GetDaysOfRoutesUseCase, 
    GetFilteredRoutesUseCase, 
    GetRoutesInfoUseCase,
    GetDataForEditingRequestUseCase,
    UpdateRequestUseCase,
    ExportFilteredRoutesUseCase, 
} from "../../../domain/useCases/routesInfo/routesTableUseCase";
import { GenerateRouteMessagesUseCase } from '../../../domain/useCases/routesInfo/generateRouteMessagesUseCase';
import { RoutesRepository } from "../../../data/repositories/routesInfo/routesRepository";
import '../../../css/tokens/colors.css';
import { isValidSearchText } from "../utils/searchValidation";

import { getRoutesTableColumns } from '../utils/routesTableColumnDefinitions';
import ProblemAlert from "../../../components/Template/ProblemAlert";
import AceptAlert from "../../../components/Template/AceptAlert";
import usePrompt from '../utils/usePrompt';
import ValidationObserver from '../utils/validationObserver';
import { getRowKey } from '../utils/rowKey';

const DAY_NAME_MAP = {
    0: "Domingo", 1: "Lunes", 2: "Martes", 3: "Miércoles",
    4: "Jueves", 5: "Viernes", 6: "Sábado",
};

/**
 * Indica si el cliente no quiere nada: ni recolección, ni entrega, ni
 * productos extra. Solo en ese caso la fila se pinta gris oscuro.
 *
 * Se calcula con las cantidades reales de cubetas y no con el flag
 * quiere_recoleccion de la BD, porque ese flag puede quedar desactualizado
 * tras una edición manual de la tabla.
 *
 * Solo afecta el color; los mensajes de confirmación siguen usando
 * wantsCollection / wantsExtraProducts tal como vienen del backend.
 */
const clientWantsNothing = (data) => {
    if (data?.hasRequest !== true) return false;
    if (data?.wantsExtraProducts !== false) return false;

    const collectedBuckets = Number(data?.collectedBuckets ?? 0);
    const deliveredBuckets = Number(data?.deliveredBuckets ?? 0);

    return collectedBuckets === 0 && deliveredBuckets === 0;
};

/**
 * Convierte una cantidad de cubetas vacía (null, undefined o '') en 0.
 * Si el valor no es numérico lo deja tal cual para que la validación
 * del backend lo rechace con su mensaje.
 */
const toBucketCount = (value) => {
    if (value === null || value === undefined || value === '') return 0;

    const parsed = Number(value);
    return Number.isNaN(parsed) ? value : parsed;
};

/**
 * ViewModel para la gestión de información de rutas.
 * Actúa como intermediario entre la vista y la capa de dominio,
 * manejando la lógica de presentación y transformando los datos
 * para su consumo en la interfaz de usuario.
 * 
 * @function useRoutesViewModel
 */
function useRoutesViewModel(){
    const [weeks, setWeeks] = useState([]);
    const [selectedWeek, setSelectedWeek] = useState(null);
    const [daysOfRoutes, setDaysOfRoutes] = useState([]);
    const [selectedDay, setSelectedDay] = useState(undefined);
    const [routesList, setRoutesList] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [originalRoutesList, setOriginalRoutesList] = useState([]);
    const [editingRowId, setEditingRowId] = useState('');
    const [searchText, setSearchText] = useState('');
    const [searchProduct, setSearchProduct] = useState('');
    const [weeklyRoutesList, setWeeklyRoutesList] = useState([]);

    const [payMethods, setPayMethods] = useState([]);
    const payOptions = payMethods.map(r => r.id_pago);
    const payMap = Object.fromEntries(
        payMethods.map(r => [r.id_pago, r.tipo])
    )
    const [extraProducts, setExtraProducts] = useState([]);

    const getRowClass = useCallback((params) => {
        const data = params.data;
        const classes = [];
        if (data && getRowKey(data) === editingRowId) {
            classes.push("row-editing");
        }

        if (data?.hasRequest === false) {
            classes.push("row--has-no-request");
        }
        
        if (
            data?.hasRequest === true &&
            data?.status === false
        ) {
            classes.push("row-inactive");
        }

        if (clientWantsNothing(data)) {
            classes.push("row-neither");
        }

        return classes.join(" ");
    }, [editingRowId]);

    const isCellChanged = useCallback((params) => {
        const rowId = getRowKey(params.data);
        const field = params.colDef.field;

        const originalRow = originalRoutesList.find(c => getRowKey(c) === rowId);

        if(!originalRow) return false;

        const originalValue = originalRow[field];
        const currentValue = params.value;

        if (typeof originalValue === 'object' || typeof currentValue === 'object') {
            return JSON.stringify(originalValue) !== JSON.stringify(currentValue);
        }

        return originalValue !== currentValue;
    }, [originalRoutesList]);

    const hasPendingChanges = useMemo(() => {
        return editingRowId !== '';
    }, [editingRowId]);

    usePrompt(hasPendingChanges);

    const canChangeFilters = useCallback(async () => {
        if(!hasPendingChanges){
            return true;
        }

        await ProblemAlert({
            title: "Tienes cambios pendientes",
            text: "Guarda o descarta los cambios antes de cambiar de semana o día."
        });

        return false;
    }, [hasPendingChanges]);

    const handleWeekChange = useCallback(async (week) => {
        const canChange = await canChangeFilters();

        if (!canChange) return;

        setSelectedWeek(week);
    }, [canChangeFilters]);

    const handleDayChange = useCallback(async (day) => {
        const canChange = await canChangeFilters();

        if (!canChange) return;

        setSelectedDay(day);
    }, [canChangeFilters]);

    const handleEdit = useCallback((params) => {

        if (editingRowId !== '') return;

        if (!params.data.requestId && !params.data.clientId) {
            ProblemAlert({
                title: "No se puede editar esta fila",
                text: "Este registro no tiene un cliente asociado válido."
            });
            return;
        }

        if (!params.data.requestId && (selectedWeek === null || selectedWeek === undefined)) {
            ProblemAlert({
                title: "Selecciona una semana",
                text: "Para crear una solicitud manual primero selecciona una semana específica."
            });
            return;
        }

        setEditingRowId(getRowKey(params.data));

        setTimeout(() => {
            params.api.startEditingCell({
                rowIndex: params.node.rowIndex,
                colKey: 'deliveredBuckets', 
            });
        });
    }, [editingRowId, selectedWeek]);

    const handleCancel = useCallback((params) => {
        try{
            setLoading(true);

            params.api.stopEditing(false);
            const rowId = getRowKey(params.data);
            const originalRow = originalRoutesList.find(r => getRowKey(r) === rowId);

            if(!originalRow) return;

            params.node.setData({...originalRow});

            ValidationObserver.clear();

            setEditingRowId('');

            requestAnimationFrame(() => {
                params.api.redrawRows({
                    rowNodes: [params.node]
                });
            });
        } catch (error) {
            console.log("Error discarding changes in routes table: ", error);
        } finally {
            setLoading(false);
        }
    }, [originalRoutesList]);

    const getRoutesInfo = useMemo(
        () => new GetRoutesInfoUseCase(),
        []
    );

    const getAvailableWeeks = useMemo(
        () => new GetAvailableWeeksUseCase(),
        []
    );

    const getDaysOfRoutes = useMemo(
        () => new GetDaysOfRoutesUseCase(),
        []
    );

    const getFilteredRoutes = useMemo(
        () => new GetFilteredRoutesUseCase(),
        []
    );

    const getDropdownInfo = useMemo(
        () => new GetDataForEditingRequestUseCase(),
        []
    );

    const updateRequest = useMemo(
        () => new UpdateRequestUseCase(),
        []
    );

    const exportFilteredRoutes = useMemo(
        () => new ExportFilteredRoutesUseCase(),
        []
    );

    const refreshRoutes = useCallback(async () => {
        // Sin ruta para el día solicitado, no consultar el día por defecto del API.
        const routes = selectedDay
            ? await getFilteredRoutes.execute(selectedWeek, selectedDay)
            : [];

        setRoutesList(routes);
        setOriginalRoutesList(
            JSON.parse(JSON.stringify(routes))
        );
    }, [
        selectedWeek,
        selectedDay,
        getFilteredRoutes,
    ]);

    const handleSave = useCallback(async (params) => {
        try {
            setLoading(true);
            params.api.stopEditing(false);

            if (ValidationObserver.hasErrors()) {
                ValidationObserver.clear();
                await ProblemAlert({
                    title: "Error en los datos ingresados",
                    text: "Corrige los campos inválidos antes de guardar."
                });
                return;
            }

            const collectedBuckets = toBucketCount(params.data.collectedBuckets);
            const deliveredBuckets = toBucketCount(params.data.deliveredBuckets);

            // Muestra el 0 en la celda vacía antes de enviar
            if (collectedBuckets !== params.data.collectedBuckets) {
                params.node.setDataValue('collectedBuckets', collectedBuckets);
            }
            if (deliveredBuckets !== params.data.deliveredBuckets) {
                params.node.setDataValue('deliveredBuckets', deliveredBuckets);
            }

            const updatedData = {
                ...params.data,
                collectedBuckets,
                deliveredBuckets,
                weekIndex: selectedWeek,
            };

            const result = await updateRequest.execute(updatedData);

            if (result?.success === false) {
                throw new Error(result.message || "El servidor rechazó los cambios");
            }

            await refreshRoutes();

            setEditingRowId('');
            await AceptAlert({});
        } catch (error) {
            const backendData = error.response?.data;
            const details = backendData?.errors
                ? Object.values(backendData.errors).join(' ')
                : '';
            const message = backendData?.message
                || error.message
                || "Ocurrió un error al guardar los cambios";
            await ProblemAlert({
                title: "Error al guardar",
                text: details ? `${message}: ${details}` : message,
            });
        } finally {
            ValidationObserver.clear();
            setLoading(false);
        }
    }, [updateRequest, refreshRoutes, selectedWeek]);


    const generateRouteMessages = useMemo(
        () => new GenerateRouteMessagesUseCase(new RoutesRepository()),
        []
    );

    const formPath = "/inicio-sesion?redirect=/formulario-recoleccion";
    const formUrl = `https://compospetmx.org${formPath}`;
    const formLink = `¡Excelente día!

*¿Te anotamos para recolección mañana?* 🪣🚛
Apóyanos contestando el formulario de recolección de nuestra página ${formUrl} para registrar tu recolección 🫶🏼`;

    const copyLinkInfo = {
        text: "Formulario de recolección",
        link: formLink,
        bubbleMessage: "¡Copiado!",
    };

    /**
     * Genera mensajes de confirmación para la semana y día seleccionados.
     *
     * Valida que existan filtros seleccionados antes de ejecutar el caso de uso.
     * Si la operación es exitosa, abre automáticamente el archivo de Google Sheets
     * generado en una nueva pestaña del navegador.
     *
     * @async
     * @returns {Promise<void>}
     * @throws {Error} Lanza un error si faltan filtros o si falla la generación de mensajes.
     */
    const handleGenerateMessages = useCallback(async () => {
        if (selectedWeek === null || !selectedDay) {
            throw new Error("Selecciona una semana y un día de ruta");
        }

        try {
            setLoading(true);
            setError(null);

            const result = await generateRouteMessages.execute(
                selectedWeek,
                selectedDay
            );

            if (result?.success === false) {
                throw new Error(result.message || "No hay mensajes para generar");
            }

            return result.data.sheetUrl;
        } finally {
            setLoading(false);
        }
    }, [selectedWeek, selectedDay, generateRouteMessages]);



    // Función para determinar si una fila debe tener fondo
    const hasRowBackground = useCallback((data) => {
        const rowClass = getRowClass({ data });

        return rowClass === "row-inactive" ||
            rowClass === "row-neither";
    }, [getRowClass]);

    // funcion que determina si el fondo es rojo
    const hasRedBackground = useCallback((data) => {
        return getRowClass({ data }) === "row-inactive";
    }, [getRowClass]);


    const handleSearchProduct = (value) => {
        if (!isValidSearchText(value)) return;
        setSearchProduct(value);
    };

    // ==================== CONFIGURACIÓN DE TABLA ====================
    const columnDefinitions = useMemo(() => 
        getRoutesTableColumns({
            editingRowId,
            isCellChanged,
            hasRowBackground,
            hasRedBackground,
            handleEdit,
            handleCancel,
            handleSave,
            loading,
            payMap,
            payOptions,
            extraProducts,
            getRowClass,
            handleSearchProduct,
            searchProduct,
            showProblemAlert: async (title, text) => {
                await ProblemAlert({
                    title,
                    text
                });
            },
        }),
    [editingRowId, 
        handleEdit, 
        handleCancel, 
        handleSave, 
        isCellChanged, 
        loading, 
        payMap, 
        payOptions, 
        extraProducts, 
        getRowClass,
        handleSearchProduct,
        searchProduct,
    ]);

    /**
     * Configuración por defecto para todas las columnas de la tabla.
     * Habilita ordenamiento, redimensionamiento y tooltips.
     */
    const defaultColDef = {
        resizable: true,
        sortable: true,
        wrapHeaderText: true,
        autoHeaderHeight: true,
        // Aplica estilo de negrita a toda la fila si tiene fondo rojo
        cellStyle: (params) => {
            if (hasRedBackground(params.data)) {
                return {
                    fontWeight: "var(--font-weight-bold)",
                };
            }

            return null;
        },
    };

    const getDefaultDay = (days, date = new Date()) => {
        const normalizeDay = (text) => String(text ?? '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase();
        const baseDay = normalizeDay(DAY_NAME_MAP[date.getDay()]);

        // El backend ya ordena el catálogo; no dar prioridad al sufijo "1".
        return days.find(day => {
            const words = normalizeDay(day.dia_ruta).match(/[a-z]+/g) ?? [];
            return words.includes(baseDay);
        })?.dia_ruta ?? null;
    };

    const formatWeeks = (weeks) => {
        const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);
        const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;

        return weeks.map((week) => {
            const startDate = new Date(week.weekStart);
            const endDate = new Date(week.weekEnd);

            const startMonth = capitalize(
                startDate.toLocaleString("es-MX", { month: "long", timeZone: "UTC" })
            );
            const endMonth = capitalize(
                endDate.toLocaleString("es-MX", { month: "long", timeZone: "UTC" })
            );

            // El mes "dueño" de la semana sigue siendo el de weekEnd (regla ya definida:
            // la semana se nombra según el mes que empieza en ella).
            const ownerYear = endDate.getUTCFullYear();
            const ownerMonth = endDate.getUTCMonth();

            // Lunes de la semana que contiene el día 1 de ese mes.
            // Esto define, de forma fija y sin depender del arreglo truncado,
            // dónde empieza la "Semana 1" real de ese mes.
            const firstOfMonth = new Date(Date.UTC(ownerYear, ownerMonth, 1));
            const dow = firstOfMonth.getUTCDay();
            const diffToMonday = dow === 0 ? -6 : 1 - dow;
            const firstWeekMonday = new Date(firstOfMonth);
            firstWeekMonday.setUTCDate(firstWeekMonday.getUTCDate() + diffToMonday);

            // NUEVO: número de semana calculado por posición real, no por conteo del arreglo.
            const weekNumber = Math.round(
                (startDate.getTime() - firstWeekMonday.getTime()) / MS_PER_WEEK
            ) + 1;

            const monthsOverlap = startDate.getUTCMonth() !== endDate.getUTCMonth()
                || startDate.getUTCFullYear() !== endDate.getUTCFullYear();

            const monthLabel = monthsOverlap
                ? `${startMonth}/${endMonth}`
                : endMonth;

            return {
                ...week,
                label: `Semana ${weekNumber} - ${monthLabel}`,
            };
        });
    };

    const handleSearchText = (value) => {
        if (!isValidSearchText(value)) return;
        setSearchText(value);
    };
    
    const filteredRoutesList = useMemo(() => {
        const filtered = routesList.filter((route) => {
            const fullName = `${route.name || ''}`.toLowerCase();

            return searchText.trim()
                ? fullName.includes(searchText.trim().toLowerCase())
                : true;
        });

        return [...filtered].sort((a, b) => {
            if (a.status === null && b.status !== null) return 1;
            if (a.status !== null && b.status === null) return -1;
            return 0;
        });

    }, [routesList, searchText]);

    useEffect(() => {
        async function fetchDropdownInfo() {
            try {
                const data = await getDropdownInfo.execute();
                setPayMethods(data.payMethods);
                setExtraProducts(data.extraProducts);
            } catch (error) {
                setError(error.message || "Error al cargar información de dropdowns");
            }
        }
        fetchDropdownInfo();
    }, []);

    useEffect(() => {
        async function initialize() {
            setLoading(true);
            try {
                const [weeksData, daysData] = await Promise.all([
                    getAvailableWeeks.execute(),
                    getDaysOfRoutes.execute(),
                ]);

                const formattedWeeks = formatWeeks(weeksData);
                setWeeks(formattedWeeks);
                setDaysOfRoutes(daysData);

                const currentIndex = weeksData.findIndex(week => {
                    const now = new Date();
                    return now >= new Date(week.weekStart) && now < new Date(week.weekEnd);
                });

                const weekIdx = currentIndex >= 0 ? currentIndex : weeksData.length - 1;
                const defaultDay = getDefaultDay(daysData);

                setSelectedWeek(weekIdx);
                setSelectedDay(defaultDay);

                const routes = defaultDay === null
                    ? []
                    : await getFilteredRoutes.execute(weekIdx, defaultDay);
                setRoutesList(routes);
                setOriginalRoutesList(JSON.parse(JSON.stringify(routes)));

            } catch (err) {
                setError(err.message || "Error al inicializar");
            } finally {
                setLoading(false);
            }
        }
        initialize();
    }, []);

    const isInitialized = useRef(false);

    useEffect(() => {
        if (!isInitialized.current) {
            isInitialized.current = true;
            return;
        }

        if (selectedWeek !== null && (isNaN(selectedWeek) || selectedWeek < 0)) return;

        async function fetchRoutes() {
            try {
                setLoading(true);
                setError(null);
                await refreshRoutes();
            } catch (error) {
                setError(error.message || "Error al cargar la información");

            } finally {
                setLoading(false);
            }
        }

        fetchRoutes();
    }, [selectedWeek, selectedDay, refreshRoutes]);

    // carga todas las rutas de la semana seleccionada
    useEffect(() => {
        if (isNaN(selectedWeek) || selectedWeek < -1 || !daysOfRoutes.length) return;

        async function fetchWeeklyRoutes() {
            try {
                const routes = (
                    await Promise.all(
                        daysOfRoutes.map(day =>
                            getFilteredRoutes.execute(
                                selectedWeek,
                                day.dia_ruta
                            )
                        )
                    )
                ).flat();

                setWeeklyRoutesList(routes);

            } catch {
                setWeeklyRoutesList([]);
            }
        }

        fetchWeeklyRoutes();

    }, [
        selectedWeek,
        daysOfRoutes,
        getFilteredRoutes
    ]);

    const resetFilters = () => {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
    
        const currentIndex = weeks.findIndex(week => {
            return (
                tomorrow >= new Date(week.weekStart) &&
                tomorrow < new Date(week.weekEnd)
            );
        });
    
        const weekIndex = currentIndex >= 0 ? currentIndex : weeks.length - 1;
    
        setSelectedWeek(weekIndex);
        setSelectedDay(getDefaultDay(daysOfRoutes, tomorrow));
    };

    /**
     * Exporta a Google Sheets la información de rutas correspondiente
     * a la semana y día actualmente seleccionados en los filtros de la tabla.
     * Abre la hoja resultante en una nueva pestaña si la exportación es exitosa.
     *
     * @async
     * @returns {Promise<string>} URL de la hoja generada.
     * @throws {Error} Si faltan filtros o falla la exportación.
     */
    const handleExportRoute = useCallback(async () => {
        if (selectedWeek === null || selectedWeek === undefined || !selectedDay) {
            throw new Error("Selecciona una semana y un día de ruta para exportar.");
        }

        try {
            setLoading(true);
            setError(null);

            const result = await exportFilteredRoutes.execute(selectedWeek, selectedDay);

            if (result?.success === false) {
                throw new Error(result.message || "No se pudo exportar la información");
            }

            return result.data.sheetUrl;
        } finally {
            setLoading(false);
        }
    }, [selectedWeek, selectedDay, exportFilteredRoutes]);

    // formatea montos a moneda
    const formatCurrency = (amount) => {
        const numericAmount = Number(amount) || 0;
        const formattedAmount = Math.abs(numericAmount).toLocaleString(
            'es-MX',
            {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
            }
        );

        if (numericAmount < 0) {
            return `-$${formattedAmount}`;
        }

        return `$${formattedAmount}`;
    };

    // convierte valores a número
    const getNumberValue = (value) => {
        if (!value) return 0;

        return Number(
            String(value)
                .replaceAll('$', '')
                .replaceAll(',', '')
                .trim()
        ) || 0;
    };

    // obtiene total a pagar
    const getTotalToPay = (route) => {
        return getNumberValue(route.totalToPay);
    };

    // obtiene total pagado
    const getTotalPaid = (route) => {
        return getNumberValue(route.totalPaid);
    };

    // calcula saldo pendiente
    const getPending = (route) => {
        return getTotalToPay(route) - getTotalPaid(route);
    };

    // contador de sumatoria total
    const dayTotalAmount = useMemo(() => {
        return filteredRoutesList.reduce(
            (total, route) => total + getTotalToPay(route),
            0
        );
    }, [filteredRoutesList]);

    // contador de ruta pagado
    const routePayedAmount = useMemo(() => {
        return filteredRoutesList.reduce(
            (total, route) => total + getTotalPaid(route),
            0
        );
    }, [filteredRoutesList]);

    // contador de ruta pendiente
    const routePendingAmount = useMemo(() => {
        return filteredRoutesList.reduce((total, route) => {
            const pending = getPending(route);

            return pending > 0
                ? total + pending
                : total;

        }, 0);

    }, [filteredRoutesList]);

    // aplica filtro de búsqueda para semana
    const filteredWeeklyRoutesList = useMemo(() => {
        const query = searchText.trim().toLowerCase();

        if (!query) {
            return weeklyRoutesList;
        }

        return weeklyRoutesList.filter(route =>
            `${route.name || ''}`
                .toLowerCase()
                .includes(query)
        );

    }, [
        weeklyRoutesList,
        searchText
    ]);

    // contador semanal pagado
    const weeklyPayedAmount = useMemo(() => {
        return filteredWeeklyRoutesList.reduce(
            (total, route) => total + getTotalPaid(route),
            0
        );

    }, [filteredWeeklyRoutesList]);

    // contador semanal pendiente
    const weeklyPendingAmount = useMemo(() => {
        return filteredWeeklyRoutesList.reduce((total, route) => {
            const pending = getPending(route);

            return pending > 0
                ? total + pending
                : total;

        }, 0);

    }, [filteredWeeklyRoutesList]);

    return {
        routesList: filteredRoutesList,
        weeks,
        selectedWeek,
        setSelectedWeek: handleWeekChange,
        daysOfRoutes,
        selectedDay,
        setSelectedDay: handleDayChange,
        loading,
        error,
        columnDefinitions,
        defaultColDef,
        resetFilters,
        copyLinkInfo,
        handleGenerateMessages,
        getRowClass,
        searchText,
        setSearchText,
        handleSearchText,
        dayTotalAmount: formatCurrency(dayTotalAmount),
        routePayedAmount: formatCurrency(routePayedAmount),
        routePendingAmount: formatCurrency(routePendingAmount),
        weeklyPayedAmount: formatCurrency(weeklyPayedAmount),
        weeklyPendingAmount: formatCurrency(weeklyPendingAmount),
        handleExportRoute,
    }
}

export default useRoutesViewModel;
