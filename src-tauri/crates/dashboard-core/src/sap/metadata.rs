//! The EDMX `$metadata` document of an OData v2 or v4 service: entity types with their keys,
//! properties and navigation properties, and the entity sets of its containers.

use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Version {
    V2,
    V4,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Property {
    pub name: String,
    /// `Edm.String`, a complex type's qualified name, or `Collection(…)`.
    pub ty: String,
    /// `sap:display-format="Date"` on an `Edm.DateTime`.
    pub date_only: bool,
    /// `sap:label`.
    pub label: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
enum Target {
    /// v4: the type, `Collection(…)` for many.
    Typed(String),
    /// v2: the association and the role at the far end.
    Role { relationship: String, to_role: String },
}

#[derive(Clone, Debug, Default, PartialEq)]
struct EntityType {
    base: Option<String>,
    keys: Vec<String>,
    properties: Vec<Property>,
    navigation: Vec<(String, Option<Target>)>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct EntitySet {
    pub name: String,
    pub ty: String,
    pub label: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Metadata {
    pub version: Version,
    types: HashMap<String, EntityType>,
    pub sets: Vec<EntitySet>,
    /// v2 association ends: (association, role) → entity type and whether the end is many.
    ends: HashMap<(String, String), (String, bool)>,
    aliases: HashMap<String, String>,
}

fn attr(e: &BytesStart, name: &str) -> Option<String> {
    e.attributes().flatten().find(|a| a.key.local_name().as_ref() == name).and_then(|a| a.normalized_value(XmlVersion::Implicit1_0).ok().map(|v| v.into_owned()))
}

#[derive(Default)]
struct Parser {
    version: Option<Version>,
    namespace: String,
    types: HashMap<String, EntityType>,
    sets: Vec<EntitySet>,
    ends: HashMap<(String, String), (String, bool)>,
    aliases: HashMap<String, String>,
    entity: Option<(String, EntityType)>,
    association: Option<String>,
    in_key: bool,
    /// Depth inside a `ComplexType`, whose properties are not an entity's.
    complex: u32,
}

impl Parser {
    fn open(&mut self, e: &BytesStart, empty: bool) {
        let qualified = |ns: &str, name: Option<String>| name.map(|n| format!("{ns}.{n}"));
        match e.local_name().as_ref() {
            "Edmx" => {
                self.version = attr(e, "Version").map(|v| if v.starts_with('4') { Version::V4 } else { Version::V2 });
            }
            "Schema" => {
                self.namespace = attr(e, "Namespace").unwrap_or_default();
                if let Some(alias) = attr(e, "Alias") {
                    self.aliases.insert(alias, self.namespace.clone());
                }
            }
            "EntityType" => {
                if let Some(name) = qualified(&self.namespace, attr(e, "Name")) {
                    let t = EntityType { base: attr(e, "BaseType"), ..EntityType::default() };
                    if empty {
                        self.types.insert(name, t);
                    } else {
                        self.entity = Some((name, t));
                    }
                }
            }
            "ComplexType" if !empty => self.complex += 1,
            "Key" if !empty => self.in_key = true,
            "PropertyRef" if self.in_key && self.complex == 0 => {
                if let (Some((_, t)), Some(name)) = (self.entity.as_mut(), attr(e, "Name")) {
                    t.keys.push(name);
                }
            }
            "Property" if self.complex == 0 => {
                if let (Some((_, t)), Some(name)) = (self.entity.as_mut(), attr(e, "Name")) {
                    let ty = attr(e, "Type").unwrap_or_default();
                    let date_only = ty == "Edm.DateTime" && attr(e, "display-format").is_some_and(|f| f.eq_ignore_ascii_case("Date"));
                    t.properties.push(Property { name, ty, date_only, label: attr(e, "label") });
                }
            }
            "NavigationProperty" if self.complex == 0 => {
                if let (Some((_, t)), Some(name)) = (self.entity.as_mut(), attr(e, "Name")) {
                    let target = match (attr(e, "Type"), attr(e, "Relationship"), attr(e, "ToRole")) {
                        (Some(ty), _, _) => Some(Target::Typed(ty)),
                        (None, Some(relationship), Some(to_role)) => Some(Target::Role { relationship, to_role }),
                        _ => None,
                    };
                    t.navigation.push((name, target));
                }
            }
            "Association" if !empty => self.association = qualified(&self.namespace, attr(e, "Name")),
            "End" => {
                if let (Some(assoc), Some(role), Some(ty)) = (self.association.clone(), attr(e, "Role"), attr(e, "Type")) {
                    let many = attr(e, "Multiplicity").as_deref() == Some("*");
                    self.ends.insert((assoc, role), (ty, many));
                }
            }
            "EntitySet" => {
                if let (Some(name), Some(ty)) = (attr(e, "Name"), attr(e, "EntityType")) {
                    self.sets.push(EntitySet { name, ty, label: attr(e, "label") });
                }
            }
            _ => {}
        }
    }

    fn close(&mut self, name: &str) {
        match name {
            "EntityType" if self.complex == 0 => {
                if let Some((name, t)) = self.entity.take() {
                    self.types.insert(name, t);
                }
            }
            "ComplexType" => self.complex = self.complex.saturating_sub(1),
            "Key" => self.in_key = false,
            "Association" => self.association = None,
            _ => {}
        }
    }
}

impl Metadata {
    /// `None` when `xml` is not an EDMX document.
    pub fn parse(xml: &str) -> Option<Metadata> {
        let mut reader = Reader::from_str(xml);
        reader.config_mut().trim_text(true);
        let mut p = Parser::default();
        loop {
            match reader.read_event().ok()? {
                Event::Start(e) => p.open(&e, false),
                Event::Empty(e) => p.open(&e, true),
                Event::End(e) => p.close(e.local_name().as_ref()),
                Event::Eof => break,
                _ => {}
            }
        }
        Some(Metadata { version: p.version?, types: p.types, sets: p.sets, ends: p.ends, aliases: p.aliases })
    }

    /// A qualified name with its schema alias replaced by the namespace.
    fn unalias(&self, name: &str) -> String {
        match name.rsplit_once('.') {
            Some((ns, local)) => match self.aliases.get(ns) {
                Some(full) => format!("{full}.{local}"),
                None => name.to_string(),
            },
            None => name.to_string(),
        }
    }

    fn chain(&self, ty: &str) -> Vec<&EntityType> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut next = Some(self.unalias(ty));
        while let Some(name) = next.take() {
            if !seen.insert(name.clone()) {
                break;
            }
            let Some(t) = self.types.get(&name) else { break };
            out.push(t);
            next = t.base.as_deref().map(|b| self.unalias(b));
        }
        out.reverse();
        out
    }

    pub fn set(&self, name: &str) -> Option<&EntitySet> {
        self.sets.iter().find(|s| s.name == name)
    }

    /// The properties of `ty`, its base types' first.
    pub fn properties(&self, ty: &str) -> Vec<&Property> {
        self.chain(ty).into_iter().flat_map(|t| &t.properties).collect()
    }

    pub fn keys(&self, ty: &str) -> Vec<String> {
        self.chain(ty).into_iter().find(|t| !t.keys.is_empty()).map(|t| t.keys.clone()).unwrap_or_default()
    }

    pub fn navigation(&self, ty: &str) -> HashSet<String> {
        self.chain(ty).into_iter().flat_map(|t| t.navigation.iter().map(|(n, _)| n.clone())).collect()
    }

    /// The entity type a navigation property of `ty` leads to, and whether it leads to many.
    pub fn navigate(&self, ty: &str, name: &str) -> Option<(String, bool)> {
        let chain = self.chain(ty);
        let (_, target) = chain.iter().flat_map(|t| &t.navigation).find(|(n, _)| n == name)?;
        match target.as_ref()? {
            Target::Typed(t) => match t.strip_prefix("Collection(").and_then(|r| r.strip_suffix(')')) {
                Some(inner) => Some((self.unalias(inner), true)),
                None => Some((self.unalias(t), false)),
            },
            Target::Role { relationship, to_role } => self.ends.get(&(self.unalias(relationship), to_role.clone())).map(|(t, many)| (self.unalias(t), *many)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const V2: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:sap="http://www.sap.com/Protocols/SAPData">
 <edmx:DataServices m:DataServiceVersion="2.0">
  <Schema Namespace="ZSALES_SRV" xml:lang="en" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">
   <EntityType Name="Order" sap:content-version="1">
    <Key><PropertyRef Name="OrderId"/></Key>
    <Property Name="OrderId" Type="Edm.String" Nullable="false" MaxLength="10" sap:label="Pedido"/>
    <Property Name="OrderDate" Type="Edm.DateTime" Precision="0" sap:display-format="Date" sap:label="Fecha &amp; hora"/>
    <Property Name="Amount" Type="Edm.Decimal" Precision="15" Scale="2"/>
    <NavigationProperty Name="to_Items" Relationship="ZSALES_SRV.OrderItems" FromRole="FromRole_Order" ToRole="ToRole_Item"/>
   </EntityType>
   <EntityType Name="Item"><Key><PropertyRef Name="OrderId"/><PropertyRef Name="ItemNo"/></Key><Property Name="OrderId" Type="Edm.String"/><Property Name="ItemNo" Type="Edm.String"/></EntityType>
   <ComplexType Name="Address"><Property Name="City" Type="Edm.String"/></ComplexType>
   <Association Name="OrderItems"><End Type="ZSALES_SRV.Order" Multiplicity="1" Role="FromRole_Order"/><End Type="ZSALES_SRV.Item" Multiplicity="*" Role="ToRole_Item"/></Association>
   <EntityContainer Name="ZSALES_SRV_Entities" m:IsDefaultEntityContainer="true">
    <EntitySet Name="Orders" EntityType="ZSALES_SRV.Order" sap:label="Pedidos"/>
    <EntitySet Name="Items" EntityType="ZSALES_SRV.Item"/>
    <AssociationSet Name="OrderItems_AssocSet" Association="ZSALES_SRV.OrderItems"><End EntitySet="Orders" Role="FromRole_Order"/><End EntitySet="Items" Role="ToRole_Item"/></AssociationSet>
   </EntityContainer>
  </Schema>
 </edmx:DataServices>
</edmx:Edmx>"#;

    const V4: &str = r#"<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
 <edmx:DataServices>
  <Schema Namespace="com.example.sales.v0001" Alias="SAP__self" xmlns="http://docs.oasis-open.org/odata/ns/edm">
   <EntityType Name="BaseDoc" Abstract="true"><Key><PropertyRef Name="Id"/></Key><Property Name="Id" Type="Edm.String" Nullable="false"/></EntityType>
   <EntityType Name="Order" BaseType="SAP__self.BaseDoc">
    <Property Name="Day" Type="Edm.Date"/>
    <Property Name="Address" Type="SAP__self.Address"/>
    <NavigationProperty Name="_Item" Type="Collection(SAP__self.Item)"/>
   </EntityType>
   <EntityType Name="Item"><Key><PropertyRef Name="No"/></Key><Property Name="No" Type="Edm.Int32"/></EntityType>
   <EntityContainer Name="Container"><EntitySet Name="Orders" EntityType="SAP__self.Order"><NavigationPropertyBinding Path="_Item" Target="Items"/></EntitySet></EntityContainer>
  </Schema>
 </edmx:DataServices>
</edmx:Edmx>"#;

    #[test]
    fn reads_v2_types_keys_labels_and_associations() {
        let m = Metadata::parse(V2).unwrap();
        assert_eq!(m.version, Version::V2);
        let set = m.set("Orders").unwrap();
        assert_eq!((set.ty.as_str(), set.label.as_deref()), ("ZSALES_SRV.Order", Some("Pedidos")));
        let props = m.properties(&set.ty);
        let names: Vec<&str> = props.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["OrderId", "OrderDate", "Amount"]);
        assert!(props[1].date_only);
        assert_eq!(props[1].label.as_deref(), Some("Fecha & hora"));
        assert_eq!(m.keys(&set.ty), ["OrderId"]);
        assert!(m.navigation(&set.ty).contains("to_Items"));
        assert_eq!(m.navigate(&set.ty, "to_Items"), Some(("ZSALES_SRV.Item".to_string(), true)));
        assert_eq!(m.keys("ZSALES_SRV.Item"), ["OrderId", "ItemNo"]);
        assert!(m.properties("ZSALES_SRV.Address").is_empty(), "complex types are not entity types");
    }

    #[test]
    fn reads_v4_aliases_base_types_and_typed_navigation() {
        let m = Metadata::parse(V4).unwrap();
        assert_eq!(m.version, Version::V4);
        let ty = m.set("Orders").unwrap().ty.clone();
        let names: Vec<String> = m.properties(&ty).iter().map(|p| p.name.clone()).collect();
        assert_eq!(names, ["Id", "Day", "Address"]);
        assert_eq!(m.keys(&ty), ["Id"]);
        assert_eq!(m.navigate(&ty, "_Item"), Some(("com.example.sales.v0001.Item".to_string(), true)));
    }

    #[test]
    fn refuses_what_is_not_edmx() {
        assert!(Metadata::parse("<html><body>Logon</body></html>").is_none());
        assert!(Metadata::parse("{\"d\":{}}").is_none());
        assert!(Metadata::parse("<edmx:Edmx Version=\"1.0\"><unclosed").is_none());
    }
}
